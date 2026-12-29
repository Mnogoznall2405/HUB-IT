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

## Bulk filling existing Excel and Word tables

Use `edit_xlsx` or `edit_docx` with a new output path and a standalone `fillByKey` operation in `planJson`. For example, the following Excel plan fills empty cells headed “Head” for every matching “Unit” on the named worksheet.

```json
[{"op":"fillByKey","sheet":"Plan","key":"Unit","target":"Head","values":{"Sales":"A. Lee"}}]
```

For Word replace `"sheet":"Plan"` with `"table":1` for the first body table. Use unique headers and set optional `headerRow` to their 1-based row number below a title. Literal map matching ignores case and surrounding whitespace. Keys and values are literal text. The worker has no access to the directory. Resolve names with the authorized HUB tools and omit ambiguous matches.

- Set the tool argument `preview=true` and omit `values` for up to 50 distinct keys with empty targets. If `truncated` is true, use the returned `nextOffset` as `offset` in the next preview operation.
- Commit with `preview=false`, no offset, up to 200 unique pairs and at most 10,000 changed rows. Keys are limited to 200 characters and values to 512. The worker rejects unknown or duplicate keys and leaves populated targets and formulas untouched. For subsequent batches use the last verified copy as input and a fresh output path.
- Check artifact validity, `report.filled`, `verified`, `occupied`, `unmatchedRows` and `formulaKeysSkipped`. The worker reopens the in-memory copy, verifies the changed keys and values and validates the package. Blank keys are ignored. Formula results need recalculation by Excel.
- Use rectangular data with simple text. Vertical key groups are supported when each row is present. Destinations must be unmerged. Protected documents, shifted Word rows, complex Word targets, and Excel array or shared formula ranges crossing the selected columns may require manual handling.

### Join from a workbook

Replace the literal values map with a source object for a local, case-sensitive match after trimming keys.

    [{"op":"fillByKey","sheet":"Order","headerRow":2,"key":"Code","target":"Cost",
      "source":{"path":"input/prices.xlsx","sheet":"Prices","key":"SKU","value":"Price","numeric":true}}]

Use text codes to preserve leading zeros. Only unique source keys with nonblank values are transferred. Duplicate source keys are skipped even when their values agree. The report lists up to 20 unmatched and duplicate keys. Numeric mode is for plain amounts with at most two decimal places. Other values are literal text. The same source can fill Word table cells. Source, comparison and analysis sheets allow up to eight leading single-cell titles merged horizontally, followed by one plain header row. Choose the sheet when a workbook has multiple sheets.

### Plain Word contracts

Use inspect_template to discover ContractFields, then fill_template with named scalarValues. Double-braced fields such as {{Number}} can repeat in paragraphs, table cells, headers and footers. Values inherit the first run's formatting. The worker verifies the affected paragraphs after reopening. Default Fail requires nonempty values for every field. Tagged controls and repeating records use their native workflow. Avoid mixing them with these plain markers.

## Targeted Excel and Word reads

Use the existing read-only MCP tool `read_document` for staged files. Plain reads still return bounded previews. For table cells longer than 2,000 characters, check `truncated` on the preview or on each table returned by `extract_tables`. Use the selectors below to inspect the full cell or paragraph within `maxChars`.

- For XLSX, pass `{"path":"input/book.xlsx","sheet":"Data","cellRange":"CZ5002:DC5003"}`. Select one sheet by name in a multi-sheet book. A1 addresses support optional dollar signs. A rectangle can span up to 100 columns and 5,000 cells. Each returned line has the address, the kind and a JSON-quoted stored value, separated by tabs. `formula_cached` can be stale. `formula_no_cache` has no value and must never be treated as zero. The range reader recognizes array and data-table members whose anchor lies outside the selection. Empty cells are omitted. On truncation resume at the address in the warning. No formulas are executed.
- For DOCX, `{"path":"input/terms.docx","findText":"срок оплаты"}` finds a literal substring within a paragraph, ignoring case. To see the surrounding paragraphs, use `paragraphRange` such as `"204-209"`. The 1-based body index counts empty paragraphs and paragraphs inside tables and text boxes. Headers and footers are outside this search. The limit is 200 paragraphs per result and 200 characters per query. Search results can include a clipped excerpt around a match. The paragraph numbers are for reading only. Use `inspect_document` for edit targets.
- `inspect_template` exposes supported `TextBookmarks` in simple DOCX forms. `fill_template` leaves an empty Word cursor bookmark `_GoBack` and simple PAGE or NUMPAGES fields in headers or footers intact. Complex or mixed forms still require the appropriate native template path. All Office edits require a new output file with the same extension.

### Follow-up questions on staged files

An XLSX search can start with `{"path":"input/book.xlsx","sheet":"Data","findText":"Заявка 00177"}`. It scans stored cell values on that sheet, even beyond the preview. It ignores case, searches within a cell and returns up to 200 hits. Use the resulting addresses with `cellRange` to retrieve surrounding rows. A range can also limit a search. Both selectors need an explicit sheet if the book contains multiple worksheets.

Literal text such as "#N/A" remains a value. `cell_error` and `formula_error` denote real Excel errors. If one match cannot fit in the text budget, a suffix of `_excerpt` indicates a partial value. `_match_only` indicates only the location. A clipped result has `truncated` set. Do not compute totals from partial records, Excel errors or missing caches. An empty search with missing formula caches cannot establish absence in a recalculated workbook.

The worker validates access and hashes the current locked file on every read. In memory, one workspace retains at most one complete worksheet index and one complete Word body index for these selectors. The limits are 100,000 stored cells or 10,000 paragraphs and 1,000,000 characters per index. Larger inputs are read without retaining a partial index. An index is never written to disk or shared with another worker. Ordinary previews and all write operations continue to open the source directly.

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

### Importing a CSV or TSV workbook

For `extract_tables` and `convert_document` with `conversion="csv-to-xlsx"`, set `csvDelimiter` to `"auto"` when the delimiter is unknown. The parser compares comma and semicolon using complete records with CSV quoting. A stable layout of at least two records is required for multi-column detection. Equally valid layouts, malformed or irregular data and incomplete probes require inspection. Retry with an explicit `","` or `";"` only after checking the source. Omitting `csvDelimiter` preserves comma-delimited CSV. For TSV omit it and use `tsv-to-xlsx`.

By default values remain text. For an explicit numeric import, use e.g. `numericColumns=[2]` with `decimalSeparator=","` for decimal commas. The first row is a header. Identifiers should remain text. When using the new options, a numeric import requires a complete rectangle, valid column indexes, no grouping, at most 15 significant digits and up to 28 decimal places. Quote an amount if its decimal separator matches the field delimiter. A text conversion can report `conversion_input_truncated` when bounded. Never report such a workbook as complete.

### Grouped totals (`conversion: "xlsx-analyze"`)

Call `convert_document` with `path`, `outputPath` and `analysis: {groupColumn: "Branch", amountColumn: "Cost", additionalPaths: ["input/b.xlsx"]}`. This merges one to five like-header tables (ignoring header case and order) and produces static group statistics, included rows and an optional review sheet with source positions. Select a common `sheet` if needed. Group labels and optional keys are trimmed and case-sensitive. Only specify `deduplicateBy` inside `analysis` if asked: keep the first of identical normalized rows; exclude every occurrence of conflicting keys and empty identifiers. Report exclusions. Without it all rows count. Empty amounts contribute to row counts only. Empty groups are separate. Use plain amounts with a period or comma, up to two decimal places, no thousands separators, formulas, dates or percentages. Means are rounded to cents (ties away from zero). Other fields are exported as stored text, not displayed formats. All rows, including hidden rows, are in scope. No formula evaluation or live pivot tables. The same aggregate row, cell and text budgets as comparison also apply across all generated sheets. Oversized reports fail, never truncate. Omit amountColumn for counts only, for example analysis: {groupColumn: "Филиал"} on a flat equipment export. No numeric totals or missing-amount warnings are generated in that mode.

Optional `analysis.chart` creates a native Excel chart on the first sheet `Обзор` from the same included group totals (or counts). `column` ranks at most 15 groups, `pie` shows shares of at most eight nonnegative groups with a positive total, `line` plots 2..36 consecutive calendar days (ISO, dd.MM.yyyy or whole Excel dates in built-in formats 14..17) or consecutive yyyy-MM months. Blank labels, missing group sums, ambiguous dates, invalid shares and oversized charts fail explicitly instead of visualizing partial data. Omit `chart` to request tables alone. Chart references are local to the overview, with no external links. The summary is a static snapshot, not a live pivot. Choose outputPath ending in .docx without chart to generate a factual Russian-language memo instead of the spreadsheet. Uses the same grouping and exclusion rules, overall metrics for all included rows and up to ten groups ranked by sum or count. No inferred causes or recommendations. Request XLSX to review individual excluded rows.

### XLSX comparison (`conversion: "xlsx-compare"`)

`convert_document` also reconciles 2..5 staged XLSX workbooks by key without any Office installation. Wire shape:

```json
{
  "path": "input/a.xlsx",
  "outputPath": "output/comparison.xlsx",
  "conversion": "xlsx-compare",
  "comparison": {
    "additionalPaths": ["input/b.xlsx"],
    "keyColumn": "Serial",
    "valueColumn": "Owner"
  }
}
```

`path` is the first workbook, `additionalPaths` carries 1..4 further distinct workspace paths. `sheet` selects one common worksheet name in every workbook; omit it only if each workbook has exactly one worksheet. Semantics:

- the first populated row after any merged titles is the header; key/value headers match case-insensitively, keys themselves are trimmed, case-sensitive text with leading zeros preserved (use text-formatted cells for formatted identifiers);
- `valueColumn` is optional: without it the report groups keys by presence only; with it, raw stored cell text is compared and rows are grouped as match/difference/missing/duplicate;
- duplicate keys are never paired with a single value — every duplicate source position is reported, and the missing-key and duplicate-key counters may overlap; blank keys are counted separately and empty physical rows are skipped;
- selected key/value fields must be literal cells — formulas and error values in the selected columns are rejected, only leading horizontal title merges are accepted, and nothing is recalculated;
- bounds: 5000 populated rows including headers, 50000 populated cells and 250000 selected characters across all inputs combined, 50000 output cells and 100000 output characters; the report either fits whole or fails — there is no partial truncation.

The report shows source row numbers for every verdict and the structured result carries a `comparison` summary (workbooks, rows read, distinct/matched/changed/missing/duplicate keys, blank rows).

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

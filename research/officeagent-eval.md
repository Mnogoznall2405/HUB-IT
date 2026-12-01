# OfficeAgent.NET evaluation as a HUB Assistant document-MCP candidate

Date: 2026-12-01  
Evaluator workspace: `C:\Project\opencode-artifacts\officeagent-eval\`  
Upstream: <https://github.com/ilia-sokolov/OfficeAgent.NET>  
Examined commit: `fb7afc7bc06270d458efe30967ff28062523d26d` (`2026-11-26 09:03:12 +0100`, `Date 1.3.2 on the day it is released`), shallow clone.  
Baseline compared: `C:\Project\HUB-IT-oc4-docmcp\desktop\Hub.AgentTools`.

## Verdict

**ADAPT — do not adopt the upstream MCP server as-is.**

OfficeAgent.NET is functionally much stronger than OC4 for OOXML authoring: it edits existing DOCX/PPTX/XLSX, supports real Word tracked changes, templates, formatting, images, charts, comments, compare/merge, and limited Excel formula calculation. It is also materially security-conscious: rooted providers, opaque ids, extension/size limits, plan validation, optimistic concurrency, ingestion ceilings, macro/encryption refusal, redacted provider errors, and fuzz/hardening tests.

It is nevertheless not a drop-in HUB document worker:

1. **Runtime mismatch:** the MCP server and tests target **.NET 10 only**; our supplied SDK/runtime is .NET 8.0.428/8.0.34. The unmodified solution does not even start compiling with that SDK.
2. **Write-contract mismatch:** the default save mode is **Replace**, overwriting the source in place, and filesystem creation is at the connection root rather than an output-only staging area. This conflicts with OC4's "new files below `output/`; never overwrite" contract.
3. **Exposure mismatch:** HTTP is the default transport and the upstream project itself says that server has no caller authentication. Registration/listing is enabled by default when storage exists, and cloud/network providers are compiled into the MCP binary.
4. **Parser-budget mismatch:** the ingestion ceilings are looser than OC4 and are not exposed in MCP configuration. Some ZIP/XML checks are strong, but the evidence does not show OC4-equivalent actual-decompression and whole-package XML node/attribute/text accounting before OpenXML materialization.
5. **Operational mismatch:** upstream is a one-maintainer project and supports only the latest minor; its current line explicitly treats .NET 8 as out of support.

The useful path is to **borrow or vendor the document engine subset** behind the existing OC4 broker/stdio/workspace shell, not to run `OfficeAgent.Mcp` directly. The core format libraries are currently `netstandard2.0`-compatible and compiled cleanly in the experiment below, making adaptation feasible without a .NET 10 migration.

## Decisive implementation question: OpenXML or Microsoft Office COM?

**Answer: document manipulation is pure Open XML SDK; installed Microsoft Office is not required.** Optional visual rendering is separate and uses LibreOffice/Poppler child processes, not Microsoft Office.

Evidence:

| Claim | Evidence |
|---|---|
| Core engine uses OpenXML | `src/OfficeAgent.Core/OfficeAgent.Core.csproj:13` references `DocumentFormat.OpenXml` 3.5.1; Word/PowerPoint/Excel csproj files do the same. |
| Word module is OpenXML | `src/OfficeAgent.Word/WordModule.cs:11-15` says it handles WordprocessingML and implements the format module. |
| PowerPoint module is OpenXML | `src/OfficeAgent.PowerPoint/PowerPointModule.cs:11-15` says PresentationML. |
| Excel module is OpenXML | `src/OfficeAgent.Excel/ExcelModule.cs:13-14` says it inspects/edits Open XML workbooks. |
| No production COM dependency found | `git grep` for `Microsoft.Office.Interop`, `GetTypeFromProgID`, Office application COM types found no hits in `src/`; COM hits were only test/fixture PowerShell scripts such as `samples/RequirementsReview/verify-in-word.ps1` and `tests/OfficeAgent.Tests/Corpus/encrypted/build.ps1`. |
| Optional renderer is not Office | `src/OfficeAgent.Rendering/LibreOfficeDocumentRenderer.cs` and `deploy/renderer/README.md` use LibreOffice plus Poppler; `deploy/renderer/README.md:95` identifies LibreOffice 7.4.7.2. This is optional and should remain disabled in HUB. |

## .NET/build/test status

### Unmodified checkout with the required SDK

Command:

```powershell
C:\Project\dotnet-sdk\dotnet.exe build OfficeAgent.NET.sln -c Release
```

Result: **failed before compilation**. The SDK resolver reported:

- requested SDK `10.0.100` from `global.json`;
- installed SDK `8.0.428`;
- "A compatible .NET SDK was not found".

Log: `C:\Project\opencode-artifacts\officeagent-eval\build-unmodified-dotnet8.log`.

Decisive source facts:

| Component | Target/evidence |
|---|---|
| Repo SDK pin | `global.json` requests `10.0.100` with `latestFeature`. |
| MCP server | `src/OfficeAgent.Mcp/OfficeAgent.Mcp.csproj:5-7` says ".NET 10 only" and targets `net10.0`. |
| Main tests | `tests/OfficeAgent.Tests/OfficeAgent.Tests.csproj:4` targets `net10.0`. |
| Libraries | `OfficeAgent.Abstractions`, `Core`, `Word`, `PowerPoint`, `Excel`, `Excel.Calculation`, and `AgentFramework` multi-target `netstandard2.0;net10.0`. |

### .NET 8 netstandard compatibility experiment

Only in scratch, `global.json` was temporarily changed to 8.0.428 and `TargetFrameworks=netstandard2.0` was forced. No `.cs` or `.csproj` file was edited; lockfile mutations caused by restore were reverted afterward.

| Project built with .NET 8 SDK, forced `netstandard2.0` | Result |
|---|---|
| `OfficeAgent.Core` | success, 0 warnings, 0 errors |
| `OfficeAgent.Word` | success, 0 warnings, 0 errors |
| `OfficeAgent.PowerPoint` | success, 0 warnings, 0 errors |
| `OfficeAgent.Excel` | success, 0 warnings, 0 errors |
| `OfficeAgent.Excel.Calculation` | success, 0 warnings, 0 errors |
| `OfficeAgent.AgentFramework` | success, 0 warnings, 0 errors |

Logs: `build-core-netstandard8.log` and `build-OfficeAgent.*.netstandard8.log` under the scratch directory.

**Tests were not run:** the test assembly and MCP host are `net10.0`, no .NET 10 runtime/SDK is installed in either the supplied SDK or system dotnet, and installing a newer SDK was outside the task. This means the netstandard build proves compile compatibility only; it is not a runtime or test-equivalence proof.

## MCP tool inventory

The server could not be run under .NET 8, so this inventory is from source rather than a live `initialize`/`tools/list`. MCP projection is built in `OfficeAgentMcpServer.CreateTools` (`src/OfficeAgent.Mcp/OfficeAgentMcpServer.cs:216-249`).

### Core connection-addressed tools — 7

Defined in `src/OfficeAgent.AgentFramework/OfficeAgentTools.cs:718-749`:

1. `describe_capabilities`
2. `inspect_document`
3. `find_in_document`
4. `preview_plan`
5. `apply_plan`
6. `compare_documents`
7. `preview_document_merge`

### Conditional tools

| Gate | Tools | Evidence |
|---|---|---|
| Registration enabled and storage exists | `register_document`, `list_documents`, `find_templates`, `remove_document`, `open_document`, `edit_document`, `refresh_document`, `edit_documents` (the last omitted when snapshots are required) | `OfficeAgentTools.cs:478-548`; MCP registration gate at `OfficeAgentMcpServer.cs:293-304` |
| Creation enabled | `create_document`, `discover_template`, `preview_template_batch`, `populate_template_batch`, `merge_documents` | `OfficeAgentTools.cs:550-580` |
| Inline content enabled | `create_document_content`, `inspect_document_content`, `edit_document_content` | `OfficeAgentTools.cs:582-609` |
| Ephemeral session enabled | `import_document_content`, `export_document_content` | `OfficeAgentTools.cs:611-624` |
| Connection discovery when registration or creation is useful | `list_connections` | constructed as an extra tool at `OfficeAgentMcpServer.cs:243-247` and `336-367` |

Maximum surface: **26 tools**. Effective surfaces:

- **Zero configuration:** an in-memory `session` connection and creation are implicitly enabled (`OfficeAgentMcpServer.cs:262-291`, `516-521`). Expected: 7 core + 5 creation + 2 ephemeral + `list_connections` = **15 tools**. No filesystem/cloud registration tools because no storage exists.
- **One filesystem connection, defaults (`AllowRegistration=true`, `AllowCreation=false`, snapshots not required):** 7 core + 8 registration + `list_connections` = **16 tools**.
- **Creation also enabled:** **21 tools**; inline adds 3 and ephemeral adds 2, for the maximum 26.

Important defaults:

| Option | Default | Evidence |
|---|---:|---|
| Transport | `http` | `src/OfficeAgent.Mcp/appsettings.json:8-10`; `OfficeAgentMcpOptions.cs:17-21` |
| Registration | enabled | `OfficeAgentMcpOptions.cs:24-32`; `appsettings.json:10` |
| Creation | disabled, except implicit zero-config session | `OfficeAgentMcpOptions.cs:34-45`; `OfficeAgentMcpServer.cs:507-521` |
| Inline base64 content | disabled | `OfficeAgentMcpOptions.cs:47-63` |
| Ephemeral total bytes | 100 MiB | `OfficeAgentMcpOptions.cs:89-90` |
| Per-connection file size | 100 MiB | `OfficeAgentMcpOptions.cs:189-193`, `292-296` |
| Allowed extensions per connection | `.docx` unless configured | `OfficeAgentMcpOptions.cs:192-193`, `295-296` |
| Plan snapshot required | false | `OfficeAgentMcpOptions.cs:130-140` |

## Operation matrix against OC4

OC4's six tools are defined in `Hub.AgentTools/Documents/HubDocumentTools.cs:16-75`. OC4's security contract is summarized in `Hub.AgentTools/README.md:13-46`.

| OC4 tool | OfficeAgent closest equivalent | Coverage assessment |
|---|---|---|
| `read_document` | `inspect_document`, `find_in_document` | **Partial/superset.** `inspect_document` covers Word, PowerPoint, Excel and returns structured outline/paragraphs/content controls/nodes/styles or worksheets/tables/cells (`OfficeAgentTools.cs:727-732`). It is not a simple bounded plain-text API, so an OC4-shaped adapter remains needed. |
| `read_pages` | none | **Missing.** No MCP page-text/page-range tool. Optional rendering exists as a library/deployment concern but is not exposed as a page-reading MCP tool. OOXML pagination is renderer-dependent. |
| `extract_tables` | `inspect_document` | **Partial.** Excel inspection returns worksheets, tables and bounded cell lists; Word/PowerPoint tables appear as nodes. There is no direct rectangular "extract this table as rows" MCP tool. OC4's simpler extraction contract would need an adapter. |
| `validate_artifact` | open-time package admission / `inspect_document` | **Partial.** Malformed packages are rejected when opened, but there is no dedicated non-mutating artifact-validation tool. `preview_plan` validates an edit plan, not merely the artifact. |
| `create_docx` | `create_document` + plan operations | **Major superset.** Blank or template-based DOCX, then paragraphs, tables, images, styles, headers/footers, notes, tracked changes and more (`OfficeAgentTools.cs:552-560`, plan vocabulary at `PlanOperationJsonConverter.cs:27-76`). Creation refuses an existing name (`FileSystemDocumentProvider.cs:248-261`). |
| `create_xlsx` | `create_document` + `setCell`/`appendTableRows` | **Partial/superset.** Can create a blank XLSX and write values/formulas, but the blank workbook has only `Sheet1` (`ExcelBlankDocument.cs:14-23`); there is no add/rename/delete worksheet operation in the verb map. Existing multi-sheet workbooks can be inspected/edited by sheet id. Excel formatting operations are minimal compared with Word/PPT. |

### Feature highlights

| Feature | OfficeAgent status | Evidence |
|---|---|---|
| Edit existing DOCX | **Yes** | core edit flow `preview_plan`/`apply_plan`; Word handler list at `WordModule.cs:63-96` |
| Real Word tracked changes | **Yes** | Word supports Direct + Tracked at `WordModule.cs:31`; tracked-operation examples and revision handling at `OfficeAgentTools.cs:638-662` |
| Tracked changes in PowerPoint | **No, correctly refused** | `PowerPointModule.cs:31-40` says PresentationML has no redline vocabulary |
| Tracked changes in Excel | **No** | `ExcelModule.cs:41-43` supports Direct only |
| PPTX read/create/edit | **Yes** | PowerPoint module, blank factory, extensive slide/table/image/chart/media handlers at `PowerPointModule.cs:129-165` |
| Word formatting | **Strong** | `format`, styles, tables, images, page setup, headers/footers, notes in `OfficeAgentTools.cs:648-704` |
| XLSX formulas | **Can write; optional bounded calculation** | `setCell` example at `OfficeAgentTools.cs:714-716`; calculation package description in `OfficeAgent.Excel.Calculation.csproj`; evaluator calculates only allowlisted/nonvolatile/non-array/non-circular formulas (`ClosedXmlFormulaEvaluator.cs:15-19`) |
| Multi-sheet XLSX creation | **No** | blank factory creates one `Sheet1`; no worksheet-management verbs in `PlanOperationJsonConverter.cs:27-76` |
| Existing multi-sheet XLSX editing | **Yes, by sheetId/address** | `ExcelModule.cs:74-130` iterates sheets and emits `sheetId`/A1 anchors |
| Templates/batch/compare/merge | **Yes** | creation-template support plus `discover_template`, batch tools, `compare_documents`, merge tools |

## Security review for hostile corporate documents

### Point-by-point comparison with the OC4 contract

| OC4 requirement | OfficeAgent evidence | Assessment |
|---|---|---|
| Broker chooses one private workspace; model sees only workspace-relative names | OfficeAgent uses host-configured roots and opaque provider ids. Filesystem registrations must remain under root and reparse points are rejected (`FileSystemDocumentProvider.cs:15-24`, `925-999`). However `AllowRegistration=true` lets the model choose a source anywhere under that root, and absolute paths are accepted if under root (`FileSystemDocumentProvider.cs:932-945`). | **Partial.** A root can be a broker workspace, but the model is not confined to broker-selected input files or relative names. Use a custom memory/workspace adapter or disable registration and pre-stage handles in-process. |
| Reject absolute/UNC/traversal/device/reparse/wildcard/control paths | Strong provider checks: traversal escape refused, every existing component checked for reparse points, create/new names must be bare filenames with Windows device/invalid-character checks (`FileSystemDocumentProvider.cs:932-1035`). | **Good, but weaker model.** It is root-confinement, not OC4's strict relative-path grammar. The provider itself warns path validation and I/O are not atomic (`FileSystemDocumentProvider.cs:20-24`). |
| 64 MiB per input file | Provider default is 100 MiB (`OfficeAgentMcpOptions.cs:189-193`); engine default compressed ceiling is 128 MiB (`OpenXmlIngestionLimits.cs:25-30`). | **Fail by default, configurable only partly in MCP.** Provider `MaximumBytes` can be lowered, but no MCP option for engine `OpenXmlIngestionLimits` was found. A custom host can register stricter limits (`ServiceCollectionExtensions.cs:34-40`). |
| ZIP entry count, actual decompressed size, negative metadata, expansion complexity budgets | OfficeAgent checks compressed size, declared per-part/total expanded size, entry count, duplicate/traversing names, expansion ratio, encrypted packages (`OpenXmlPackageService.cs:313-417`). Defaults: 128 MiB compressed, 512 MiB expanded, 128 MiB/part, 4000 parts, ratio 200 (`OpenXmlIngestionLimits.cs:25-55`). | **Partial.** Good central ZIP admission, but limits are looser and the implementation explicitly relies on declared lengths for the archive-wide precheck. Only `[Content_Types].xml` is visibly measured through `CountingStream` at open (`OpenXmlPackageService.cs:424-443`). No evidence of OC4-equivalent actual decompression accounting for every part before OpenXML SDK materialization. |
| XML node/depth/attribute/text/comment/PI budgets | Manifest XML uses `DtdProcessing.Prohibit`, `XmlResolver=null`, character and depth ceilings (`OpenXmlPackageService.cs:420-460`). Depth default 256 and XML characters 64M (`OpenXmlIngestionLimits.cs:45-49`). | **Partial.** Strong XXE posture for the manifest, but no demonstrated whole-package XML node/attribute/text/comment/PI budget equivalent to OC4. Main parts are force-parsed by the SDK (`OpenXmlPackageService.cs:234-263`), but the accounting boundary is not proven in source. |
| XXE protection | DTD prohibited and resolver null in manifest parsing; test covers an XXE/billion-laughs-shaped manifest (`BoundedIngestionTests.cs:230-247`). | **Positive but incomplete coverage.** No equivalent test found for every document part. OpenXML SDK behavior would need adversarial verification. |
| Only DOCX/XLSX input | Per-connection extension allowlist defaults to `.docx` and is configurable (`OfficeAgentMcpOptions.cs:192-193`). OfficeAgent also supports PPTX. | **Configurable pass.** Set exactly `.docx,.xlsx` for HUB unless PPTX is an approved expansion. |
| Output only below `output/`; never overwrite | `SaveMode.Replace` is the default (`DocumentReference.cs:79-83`) and explicitly overwrites the source (`FileSystemDocumentProvider.cs:403-447`). NewVersion/NewDocument use no-overwrite publish (`FileSystemDocumentProvider.cs:451-461`). `create_document` writes directly under connection root and also refuses existing names (`FileSystemDocumentProvider.cs:240-261`). | **Fatal mismatch for direct integration.** The model can select Replace whenever edit capability exists. No host-enforced output-only mode or `output/` restriction was found. |
| Writes serialized + file-count/workspace-byte quotas | OfficeAgent uses per-item locks, optimistic version checks and atomic temporary-file publish (`FileSystemDocumentProvider.cs:351-478`, `1171-1283`). No workspace byte/file-count quota found. | **Partial.** Good per-document concurrency, not broker quota semantics. |
| MCP stdin frame/aggregate limits; serialized tool execution | OC4 has a custom bounded stream and serialized filter (`Hub.AgentTools/README.md:25`). | **No equivalent evidence found** in OfficeAgent.Mcp; it delegates stdio to `ModelContextProtocol` (`Program.cs:44-53`). Keep OC4's bounded input/session serialization in adaptation. |
| No network | Upstream MCP compiles SharePoint, iManage, Google Drive, Box, Azure Blob and Amazon S3 providers (`OfficeAgent.Mcp.csproj` project references; `StorageConnections.cs:31-65`). HTTP is the default transport and unauthenticated (`SECURITY.md:75-80`). | **Fail by default.** Force stdio and exclude all cloud providers/network access. Inline base64 moves whole files through model context; ephemeral import/export does so only at the boundaries, but both should be disabled or host-mediated (`OfficeAgentMcpOptions.cs:47-90`). |
| No shell/child processes | Core editing starts no child process. Optional rendering starts LibreOffice/Poppler (`LibreOfficeDocumentRenderer.cs`; `docs/rendering.md`). | **Pass only if rendering is excluded.** Do not register `OfficeAgent.Rendering`. |
| Process isolation still mandatory | Upstream explicitly says ingestion ceilings are "not a security sandbox" (`OpenXmlIngestionLimits.cs:3-18`) and host controls process identity/boundaries (`SECURITY.md:69-87`). | **Same requirement as OC4.** AppContainer/Job Object/strict token and broker workspace isolation remain mandatory. |
| Macro-enabled/protected files | Macro-enabled templates are refused and macros are not copied into created documents (`OpenXmlIngestionLimits.cs:173-190`, `SECURITY.md:30-34`); encrypted/sensitivity-protected files are refused (`SECURITY.md:23-28`). | **Positive.** Continue refusing macro-enabled extensions and verify behavior with HUB adversarial fixtures. |
| Error confidentiality | Tool layer intentionally does not forward provider diagnostics that may contain absolute paths/tenant data (`OfficeAgentTools.cs:2239-2266`); connection inventory excludes credentials/URLs (`OfficeAgentMcpServer.cs:369-372`). | **Positive.** Preserve this behavior. |
| Regex denial of service | Excel search creates regexes with a 250 ms timeout (`ExcelModule.cs:197-201`); tool layer maps timeout to `regex-timeout` (`OfficeAgentTools.cs:2021-2024`). | **Positive.** Still fuzz/cap search inputs. |

### Top security concerns

1. **Default overwrite semantics** — direct use can destroy or replace the user's source document. This is the largest contract violation.
2. **Unauthenticated HTTP/network-capable server** — safe only when forced to stdio and cloud providers are removed or never configured; ideally do not reference those assemblies at all.
3. **Incomplete proof of parser resource containment** — good ZIP admission and manifest XXE defenses, but no demonstrated OC4-grade actual-decompression and full XML complexity accounting for all package parts.
4. **Model-selectable file registration/listing** — even inside a root, this is broader than broker-selected inputs and can disclose filenames/metadata; it must be replaced by host-issued handles.
5. **Large implicit dependency and network surface** — the upstream MCP binary carries AWS/Azure/cloud provider code even when a deployment only needs local files.
6. **No visible MCP frame/session budgets** — OC4's bounded stdio stream and serialized execution remain necessary.
7. **TOCTOU is explicitly not eliminated** — provider documentation says path validation and I/O are not atomic; immutable broker staging plus OS isolation is required.

## License and dependency audit

Project license is **MIT** (`LICENSE:1-21`). NuGet metadata collection is saved at `C:\Project\opencode-artifacts\officeagent-eval\nuget-license-audit.json`; output is in `nuget-license-audit.txt`.

The committed `net10.0` lock for `OfficeAgent.Mcp` contains **29 external NuGet packages** plus 13 project references. Direct external packages: `Microsoft.Extensions.AI` 10.11.0 and `ModelContextProtocol.AspNetCore` 1.4.1.

| License result | Packages |
|---|---|
| MIT | Azure.Core, Azure.Identity, Azure.Storage.Blobs, Azure.Storage.Common, ClosedXML, ClosedXML.Parser, DocumentFormat.OpenXml, DocumentFormat.OpenXml.Framework, ExcelNumberFormat, Microsoft.Bcl.AsyncInterfaces, Microsoft.Extensions.AI, Microsoft.Extensions.AI.Abstractions, Microsoft.Identity.Client, Microsoft.Identity.Client.Extensions.Msal, Microsoft.IdentityModel.Abstractions, RBush.Signed, System.ClientModel, System.IO.Hashing, System.IO.Packaging, System.Memory.Data, System.Numerics.Tensors |
| Apache-2.0 | AWSSDK.Core, AWSSDK.S3, ModelContextProtocol, ModelContextProtocol.AspNetCore, ModelContextProtocol.Core, SixLabors.Fonts |
| License file in package | Apache.Arrow 22.1.0 (`LICENSE.txt`; upstream project is Apache-licensed, but the nuspec uses a file rather than an SPDX expression) |
| Legacy license URL | System.Security.Cryptography.ProtectedData 4.5.0 points to dotnet corefx license (MIT) |

**No GPL/LGPL/AGPL or other strong copyleft NuGet dependency was identified.** The optional renderer's external LibreOffice is MPL-2.0/Apache-2.0 according to `deploy/renderer/README.md:95`, but it is not a NuGet dependency and should be excluded from the HUB worker.

Network-calling dependency surface to remove in adaptation: AWSSDK, Azure.Storage/Azure.Identity/MSAL, plus OfficeAgent's custom SharePoint/iManage/Google Drive/Box providers. Even when not configured, including them increases supply-chain, credential, and accidental-use surface.

## Maintenance and supply-chain posture

Positive signals:

- version 1.3.2 with compatibility docs, deterministic packages, committed lockfiles, CI/release workflows, SBOM attestations, security policy, fuzz target and broad tests;
- security policy scopes supported packages and documents boundary assumptions (`SECURITY.md`);
- many failure modes are deliberately designed: stable error codes, write outcomes, optimistic concurrency, snapshot staleness, no partial writes after validation failure.

Negative signals:

- very small community/single-author maintenance; `SECURITY.md:56-59` explicitly says there is one maintainer and no backup responder;
- only latest minor is security-supported (`SECURITY.md:3-21`);
- active direction is .NET 10; .NET 8 is explicitly treated as out of support in the MCP csproj comment;
- feature surface is broad and fast-moving relative to HUB's minimal document-worker need.

## Recommended integration sketch

### Recommended: adapt/vendored engine inside the existing OC4 shell

Do **not** use `OfficeAgent.Mcp` as the process boundary. Instead:

1. **Keep `Hub.AgentTools` as the outer MCP server**: broker-created workspace, strict path grammar, bounded stdio stream, serialized calls, output-only writer, ownership lock, AppContainer/Job Object isolation.
2. **Use only these OfficeAgent assemblies or vendored equivalents**: `Abstractions`, `Core`, `Word`, optionally `Excel` and `PowerPoint`. Do not reference `OfficeAgent.Mcp`, cloud providers, `AgentFramework` unless needed, `Rendering`, or `Excel.Calculation` initially.
3. **Do not use the filesystem provider.** Broker stages input bytes; the HUB host reads them itself and places them in an in-memory/session provider or a new host-owned memory adapter. The model receives opaque handles only. No `register_document`, `list_documents`, `open_document`, `edit_document`, cloud, SharePoint, or inline-base64 tools.
4. **Pre-scan all input bytes with OC4's existing OOXML budget validator** before handing them to OfficeAgent. This closes the actual-decompression/XML-complexity gap independently of upstream behavior. Only then call OfficeAgent inspect/preview/apply.
5. **Register stricter ingestion limits in DI** through `OpenXmlIngestionLimits`: start at or below OC4's values (64 MiB compressed/file, 256 MiB total expanded, 64 MiB/part, 2,000 parts, depth 64). Reject any request to raise them.
6. **Force output-only persistence**: after a successful apply/create, the HUB host obtains output bytes and writes them through `AgentWorkspace.WriteNewFileAsync` below `output/`; existing files are never overwritten. Do not expose or honor `saveMode=Replace`. If upstream types require a save mode, keep it internal as `NewDocument` and decouple it from model input.
7. **Require snapshots** for edit plans and expose a narrow HUB tool set rather than all 26 upstream tools: e.g. `inspect_office_document`, `preview_office_edit`, `apply_office_edit`, `create_office_document`. Internally use OfficeAgent plans and validation.
8. **Disable network and child processes** in the broker sandbox. No HTTP transport, no SharePoint/cloud providers, no renderer, no LibreOffice.
9. **Keep formula calculation off initially.** Permit literal/value editing first. If formulas are later enabled, use the allowlisted ClosedXML evaluator only after adversarial tests and treat calculation as a separate risk decision.
10. **Copy/adapt tests, not just code**: zip bombs with dishonest metadata, nested XML in every main part, duplicate/traversing entries, huge shared strings/styles/media, malicious relationships, macro-enabled templates, encrypted files, overwrite attempts, symlink/reparse attempts, concurrent writes, retry/idempotency.

### Possible future re-evaluation

If HUB moves to .NET 10, upstream `OfficeAgent.Mcp` could be re-evaluated as a stdio child. Even then, it would need a broker-side filter/fork because upstream still exposes Replace semantics and registration/listing behavior incompatible with OC4's mediated workspace model. Therefore .NET 10 alone does not change the verdict.

## Final conclusion

**ADAPT.** OfficeAgent.NET is the best evidence yet that pure-OpenXML, high-fidelity Office editing is feasible without Microsoft Office, and its Word tracked-changes/model-safe plan design is directly valuable to HUB Assistant. But the upstream MCP server is not safe or compatible enough to become the HUB document MCP as shipped. The correct reuse unit is the **document engine/library subset**, wrapped by OC4's proven broker workspace, bounded stdio, parser pre-scan, no-overwrite output, and AppContainer isolation.

# Security and trust-boundary review — HUB-IT memory optimization PRs

Reviewer scope: independent verification of PR diffs against `origin/main` (`a82ae5b7d`), local branch tips, the patched opencode v2.4.3 tree, and upstream v2.4.5. I did not modify product code. Line numbers for open PRs refer to the post-PR branch file; for the shim upload patch, they refer to the post-patch `packages/server/src/hub-documents.ts` embedded in the reviewed patch.

## 0. Baseline trust model verified from code

The boundary is real and deliberate:

1. The committed shim manifest is the trust anchor; provenance is diagnostic only (`desktop/opencode-shim/README.md:5-12,34`). The build deliberately withholds the native PTY executable and permits only the pinned local document worker and ripgrep, not a shell (`README.md:44-50`).
2. The restricted spawner denies non-standard commands, shell interpolation, detached children, extra fds, non-string argv, unpinned argv, execution-altering ripgrep flags, and cwd escape; only exact pinned argv is rewritten into the sealed runtime `agent-tools` directory (`upstream-patches/v2.4.2/0002-restricted-mcp-spawner.patch:99-175`). The ambient spawner remains unavailable for unrelated consumers (`0002...patch:248-260`).
3. The assistant configuration denies shell, edit/write and external-directory access and allows only the two pinned MCP servers (`desktop/Hub.Desktop/OpenCode/OpenCodeAssistantRuntime.cs:268-295`). Upstream `write` registers under the shared `edit` permission (`packages/core/src/tool/plugin/write.ts:43-53`), so the edit deny covers write/edit/patch rather than merely partial edits.
4. Document inputs are broker-staged, workspace-relative, extension/type/quota/reparse constrained (`desktop/Hub.AgentTools/Workspace/AgentWorkspace.cs:117-140`); generated output is write-once below `output/` and never overwrites (`AgentWorkspace.cs:142-164,221-235`). The documented worker boundary says the model must not choose host paths, source documents are never edited in place, and document content is data (`desktop/Hub.AgentTools/README.md:13-36,79-90`).
5. The broker tracks upload hashes and requires a prompt-file reference to be the same completed broker upload, same session, plain non-reparse file, correct length/hash, and exactly one hardlink (`desktop/Hub.AgentIsolation/OpenCodeUploadProvenanceTracker.cs:105-181`).
6. Web egress is exact-rule brokered; the sandbox does not possess the grant (`OpenCodeAssistantRuntime.cs:92-129`). The web patch binds individual user approvals to outbound requests rather than a persistent wildcard (`0005-bind-web-permission-to-egress.patch:124-216`).
7. Exported generated documents are size/hash verified and passive-content screened before reaching the user Documents folder (`desktop/Hub.Desktop/OpenCode/OpenCodeDocumentExport.cs:334-361`).

Important attacker-model fact: the memory program explicitly accepts **same-user scratch writability as outside the declared threat model** (`documentation/hub-assistant/HUB_ASSISTANT_MEMORY_OPTIMIZATION.md:24-26`). Therefore the relevant attacker is principally hostile model/document/web content inside the shim/AppContainer, not the interactive user who already owns the host process. An enterprise same-user tamper requirement would be a different, currently undocumented model.

Inventory correction: contrary to the audit prompt, #141-#146 and #150 are **open, not merged** (`C:/Temp/audit/pr-inventory.json:66-145`; only #134/#135/#136 among the quick-pass items are merged in `origin/main`). I still reviewed them as requested.

---

## 1. PR #147 — document stream-once / freeze-hold FileStream — HIGHEST PRIORITY

### Verdict-input: SECURE (no boundary erosion found); small consistency improvement, with a documentation invariant that must be updated deliberately

### What actually changed

Before, `LoadDocumentAsync` opened the staged file once, materialized it into one immutable `byte[]`, hashed exactly those bytes, and every parser pass used `new MemoryStream(Bytes)` (`origin/main:desktop/Hub.AgentTools/Documents/DocumentToolService.cs:1157-1182`).

After the PR, the loader:

- resolves the workspace file (`pr147 branch:DocumentToolService.cs:1157-1161`),
- opens a long-lived hold via `_workspace.OpenRead(file)` at `DocumentToolService.cs:1169`,
- incrementally hashes the stream at `1172-1185`,
- returns a disposable `LoadedDocument` holding that stream at `1187-1194`,
- reopens the path for each parse/materialization pass through `OpenBytes()` / `ReadAllBytes()` at `1231-1243`, and
- releases the hold only in `Dispose()` at `1246`.

`AgentWorkspace.OpenRead` uses `FileAccess.Read` + `FileShare.Read` (`desktop/Hub.AgentTools/Workspace/AgentWorkspace.cs:246-255`). Writes are serialized write-once temp-file + `File.Move(..., overwrite:false)` (`AgentWorkspace.cs:166-183,221-235`).

### TOCTOU analysis

#### Direct file replacement, deletion and write-open

The PR's central claim is technically sound on Windows for the normal sharing matrix. A successful `FileShare.Read` hold means there is no currently open writer: sharing checks are reciprocal, so an existing writer would prevent even the hold from opening. While the hold exists, a later writer cannot open the file, and rename/delete operations that need delete-sharing fail because the handle does not grant it. I confirmed this empirically on the audit Windows host with .NET `FileStream`: write-open, `File.Move`, `File.Delete`, parent-directory rename, and recursive parent deletion all failed while the hold was open.

Therefore:

- **rename over the path:** blocked while the hold exists;
- **delete/recreate:** blocked while the hold exists;
- **reparse-point substitution at the file path:** requires replacing the existing file/directory entry and is blocked;
- **hardlink swapping:** another hardlink to the same inode cannot change the bytes; replacing the path with a different hardlink requires rename/delete semantics and is blocked;
- **sharing-mode manipulation by a later opener:** a later write opener is denied; a pre-existing writer prevents the hold itself from opening, so the operation fails rather than validating a false freeze;
- **parent rename/reparse substitution:** the tested parent rename also fails while the file is open.

The remaining pre-hold window (`ResolveExistingFile` before `OpenRead`) does not create a validate/use mismatch: the hash pass begins only after the hold is acquired. If replacement happened before the hold, the replacement itself is what is hashed and parsed consistently. The broader window between broker prompt-file hash validation (`OpenCodeUploadProvenanceTracker.cs:151-181`) and the later document-tool invocation existed identically before this PR; immutable workspace staging, not the memory copy, was always the control for that window.

#### Why re-opening the path is acceptable here

Although `OpenBytes()` reopens the path rather than dup-licating the original handle, the first handle remains open for the whole `LoadedDocument` lifetime. All direct load sites are `using var` in the branch (for example `DocumentToolService.cs:117,190,341,680`; `Office.cs:47,86,153,176,222`; `Pdf.cs:238`; `Email.cs:30,177`; `Conversions.cs:48,77,108`). `LoadOfficeDocumentAsync` explicitly disposes on validation failure (`Office.cs:559-578` in the PR diff). Thus every re-open occurs while replacement/deletion is still locked out.

The OCR case is the important one: `read_pages` keeps the payload alive across the OCR invocation (`DocumentToolService.cs:190,226-247` baseline shape; PR adds the `using` rather than narrowing scope). `DocumentOcrPipeline.RecognizePagesAsync` independently re-reads and re-hashes the file and rejects a mismatch before launch (`origin/main:desktop/Hub.AgentTools/Documents/DocumentOcrPipeline.cs:129-150`). Under the PR, that re-read is still within the freeze-hold, so the old fail-closed race becomes a same-bytes success path. This is a small integrity/availability improvement, not a weakening.

### What the immutable-memory design protected better/differently

The memory design was robust even against a hypothetical writer that somehow retained access or against path-namespace manipulation after the initial read: parsers could never see anything but the original bytes. The file-hold design depends on correct retention/disposal and Windows sharing semantics. In the declared HUB threat model that dependency is acceptable: workspace mutation by unrelated same-user processes is explicitly out of scope, and in-sandbox mutation is already constrained by the edit/write/shell denies. I did not find a sandbox-only sequence that validates one byte stream and parses another.

However, the PR does not update the explicit security invariant in `desktop/Hub.AgentTools/README.md:90`: “hashing and parsing the same in-memory bytes … Immutable broker staging … mandatory.” After #147 that sentence is no longer the implementation invariant. This is not itself a runtime break, but it is a security-documentation regression because future reviewers may reason from a false primitive.

### Validate-then-execute flows for bun/agent-tools/rg/OCR

Separate from document parsing, there is a pre-existing artifact-chain window:

1. the artifact validator hashes source-tree files (`desktop/Hub.Desktop/OpenCode/OpenCodeRuntimeArtifactValidator.cs:307-320`);
2. the session then copies the source tree (`desktop/Hub.AgentIsolation/AppContainerSession.cs:358-402`) without a post-copy hash for the outer runtime;
3. it launches the copied `bun.exe` (`desktop/Hub.Desktop/OpenCode/OpenCodeBrokerSession.cs:173-177,259-287`);
4. agent-tools/rg are then pinned relative to `process.execPath` inside that copied runtime (`0002-restricted-mcp-spawner.patch:212-218,170-175`).

So the exact artifact chain is **validate source → copy source → execute copy**, not validate immutable memory → execute same bytes. A replacement of the install-tree source between steps 1 and 2 could be copied and executed without a second hash. In the declared model this is not exploitable by the shim/model: the AppContainer receives only read/execute rights to the copy (`AppContainerDirectorySecurity.cs:184-190`) and cannot write the Program Files source or sealed copy. Same-user scratch writability is explicitly accepted. The realistic residual is an install/update race or an already-privileged same-user/admin tamperer. Because installers normally close the client before replacing files (`desktop/README.md:129`) this is a hardening issue, not a #147 regression and not a rollback trigger by itself. It should be documented as a residual validate/copy window or closed by hashing the copied outer runtime as OCR already does.

The OCR path is stronger: the whole copied OCR tree — including worker dependencies — is verified after copying and before use (`OpenCodeBrokeredOcrExecutor.cs:107-129,412-501`), and invocations execute copies from that verified scratch tree (`OpenCodeBrokeredOcrExecutor.cs:170-174,196,249-270`). That design explicitly recognizes and avoids hash-to-copy TOCTOU (`OpenCodeBrokeredOcrExecutor.cs:413-419`).

### PR #147 conclusion

No attacker-controlled validation/execution split was found in the document-load change. **Do not block on security grounds.** Required/non-blocking correction: update the stale README invariant and, ideally, add a regression test proving rename/delete/write failure while the hold is open.

---

## 2. PR #137 — incremental upload spool in patch 0003

### Verdict-input: WEAKENS-BOUNDARY (limited data-lifetime/cleanup weakening; no validation or download integrity break)

### What is sound

- Upload ids are constrained to 32 lowercase hex chars and extensions to fixed allowlists (`post-patch hub-documents.ts:71-78`), so neither final nor spool filenames are path attacker-controlled.
- Final visibility is atomic: the deterministic name appears only after the handle is closed and signature/quota checks pass, through no-clobber `fs.link` (`hub-documents.ts:107-158`). The download endpoint serves only `output/`, never `input/` spool files (`161-170`).
- The final-hardlink transient is fail-closed. If the spool name cannot be unlinked, the final name is removed and the upload errors (`143-157`); prompt provenance also rejects any input whose `NumberOfLinks != 1` (`OpenCodeUploadProvenanceTracker.cs:153-159`).
- There is no practical aggregate quota bypass. At most four active uploads are admitted (`hub-documents.ts:81-90`), each is capped at 8 MiB before writing (`92-106`), and the completed-upload budget check/decrement is a synchronous pair (`127-131`). Concurrent incomplete uploads can occupy a bounded extra 32 MiB on disk, but they cannot commit beyond the 64 MiB budget. The host-side provenance tracker separately serializes accounting under a lock (`OpenCodeUploadProvenanceTracker.cs:55-99`).

### Findings

#### S1 — Partial sensitive spool files can outlive their intended lifetime on error/crash paths — Medium, lifecycle/data-at-rest weakening

Evidence: writes occur incrementally to a real file (`hub-documents.ts:98-106`). Several failure paths simply escape to the outer catch without dropping the map entry or unlinking the partial spool: write failure/zero progress inside `101-106`, read failure at `111`, or an error before the explicit validation unlink paths. The outer catch only logs and returns 404 (`173-176`). Cleanup depends on the 60-second timer (`26-36`) or the best-effort startup sweep (`38-56`); both swallow unlink failures.

Attack/defect scenario: a user uploads a sensitive contract; the disk/AV/filter driver causes an write error after 5 MiB, or the shim crashes immediately after a chunk flush. In the old design those bytes existed only in memory and disappeared with the process. In the new design a partial plaintext document remains in the persistent workspace. If the timer cannot unlink it (transient lock, ACL/AV interference) or no restart occurs, the fragment can persist well beyond 60 seconds. Because the workspace is in the sandbox data boundary this is not remotely readable, but it is a real change in data lifetime and forensic exposure.

This is why my verdict is **WEAKENS-BOUNDARY**, but limited: it does not let a partial file be represented as a validated complete upload and does not cross the OS user/AppContainer boundary.

#### S2 — Startup sweep can race the first new upload — Low, availability

Evidence: the sweep is fire-and-forget at module load (`hub-documents.ts:40-56`) and deliberately deletes every `.spool-*` name with **no age check** (`48-51`). The comment says no upload can be in flight “at process start”, but the sweep is asynchronous and not awaited; requests may start while it is still scanning/unlinking.

Defect scenario: after a shim restart, a user immediately retries an upload. If the new spool is created before the delayed `readdir`, the startup sweep treats it as an orphan and unlinks it while the live handle continues to accept writes. Final `fs.link(upload.file,target)` then fails because the source path is gone (`137`). Result is failed upload, not wrong content. No integrity break, but it is a real benign race.

#### S3 — Expiry can close/unlink a handle while another request is writing — Low, availability/correctness

Evidence: expiry invokes `dropUpload` without per-upload serialization (`32-36` and `80`), while chunks write asynchronously at `101-106`. A slow/blocked write near the expiry boundary can be closed underneath the request. The failure is fail-closed and bounded, but it can turn a nearly valid upload into a 404. No wrong file becomes final because finalization requires the same handle sequence and hash provenance.

#### Partial-file visibility assessment

A partial spool is not served by `/download` (output-only, `hub-documents.ts:161-170`) and is not a valid document-tool input because `.part` is outside the worker extension allowlist (`AgentWorkspace.cs:117-140`; `DocumentToolService.cs:67-70`). Stock OpenCode read/glob tools can potentially expose workspace files if their separate read permissions allow it, including dotfiles when requested (`tool/plugin/glob.ts:63-94`), but that is the pre-existing stock-file-tool surface rather than the document upload API. I did not find a path by which the spool is treated as a completed broker upload: completion visibility, provenance hash, nlink and session binding all remain intact.

### PR #137 conclusion

The optimization is cryptographically/atomically sound for completed files, but it moves canceled/failed partial plaintext from volatile memory into persistent workspace storage with only best-effort cleanup. **Security verdict: limited WEAKENS-BOUNDARY.** I would require a cleanup design decision before merge: synchronous per-upload error cleanup, an age-safe startup sweep, and preferably an orphan reaper beyond process start. This is fixable; it is not a BREAKS-BOUNDARY finding.

---

## 3. PR #149 — opt-in AgentTools idle watchdog

### Verdict-input: SECURE for trust boundary; Low availability race when enabled

Evidence:

- The watchdog is absent unless `HUB_AGENTTOOLS_IDLE_SHUTDOWN_MINUTES` parses to a finite positive value no greater than one week (`pr149 branch:Program.cs:58-83`; `AgentToolsIdleWatchdog.cs:59-80`). It cannot accidentally activate in current production.
- Idle requires both zero in-flight tool calls and elapsed input/output activity window (`AgentToolsActivityTracker.cs:38-46`). The serialization filter enters before invoking the tool and exits only after completion (`McpCallToolSerializationFilter.cs:18-30`), so a long OCR/conversion cannot be killed merely because stdin is quiet.
- Input bytes also count as activity (`BoundedMcpInputStream.cs:62-67`).
- Shutdown is graceful host stop plus a hard backstop (`Program.cs:66-81`).

The critical re-execution question is answered by upstream v2.4.5: a call interrupted by connection replacement is **not** sent again. OpenCode returns an explicit “may already have run … did not repeat it” error (`C:/Temp/oc-build245/packages/core/src/mcp/index.ts:1388-1401`; same user-facing rule at `1370-1374`). Consequently, even if a reply is lost, upstream does not automatically re-execute non-idempotent document tools.

Residual race: the decision and shutdown are not atomic with admission of a new MCP request. A request can arrive just after `IsIdleFor` succeeds but before `StopApplication`/`Environment.Exit` completes (`AgentToolsIdleWatchdog.cs:29-38`; `Program.cs:70-81`). It may fail or be cut off despite having arrived. Because upstream suppresses automatic retry of possibly executed calls, this is an availability/correctness race, not a double-write trust-boundary break. Document outputs are also write-once/no-overwrite (`AgentWorkspace.cs:142-164,221-235`), reducing duplicate-effect impact.

No privileged operation can be killed merely while queued behind another operation: the active head-of-queue call keeps `InFlightCalls` non-zero, and `ExitCall` re-records activity before releasing the gate. A pathological scheduler delay longer than the configured idle window before first dispatch is theoretically possible only with an imprudently tiny custom window; the feature is opt-in.

### PR #149 conclusion

No security rollback concern. Before enabling by default, document the admission/shutdown race and choose a conservative window. As an opt-in memory control it does not weaken the HUB boundary.

---

## 4. PR #151 — strip tools from compaction requests

### Verdict-input: IMPROVES-SECURITY

Upstream currently passes the entire effective tool surface into compaction requests (`patched v2.4.3 tree:packages/core/src/session/compaction.ts:884-900`, specifically `tools: context.tools` at line 895). The PR deletes exactly that line (`desktop/opencode-shim/upstream-patches/v2.4.2/0009-strip-compaction-tools.patch:4-11`).

`SessionModelRequest.prepare` explicitly supports omitted tools by substituting an empty catalog and an executor that returns “Tools are not available for this request” (`packages/core/src/session/model-request.ts:288-292`). The compaction prompt already instructs the model not to continue the task or call tools; the patch turns that instruction into an actual capability reduction for well-behaved providers and degrades hallucinated calls to a tool-less error.

Security significance in HUB is substantial, not merely token savings:

- the effective catalog can include powerful server-side `hub` MCP read tools and local `docs_*` document tools (`OpenCodeAssistantRuntime.cs:184-210,268-295`);
- upstream issue evidence cited in the audit task describes a real rogue write during compaction;
- removing schemas makes unintended compaction-time document mutation much less likely and reduces prompt-injection leverage over a phase whose only legitimate function is summarization.

`baseTranscript` still receives `context.tools` separately for names/system transcript construction (`compaction.ts:1046-1057` area), so the safety-relevant execution catalog is removed without removing model awareness needed for summarizing prior tool use. This is a positive least-privilege change. **IMPROVES-SECURITY.**

One compatibility caveat: this is a patch to v2.4.3 while #140 migrates to v2.4.5. It must be reapplied/revalidated in that migration, but that is integration risk, not a boundary weakening.

---

## 5. Quick-pass items

### #134 — MCP schema cache — SECURE; already merged, no rollback

RBAC is evaluated outside the cache on every `tools/list`: `_handle_tools_list` still iterates `_exposed_tool_ids_for_user(user_payload)` and only then appends the cached entry (`pr-134.diff:47-74`). The cache stores only the pure schema rendering keyed by `(tool_id, tool object identity)` (`pr-134.diff:9-44`). Permission changes therefore cannot be masked by a stale schema, because visibility is not cached. Re-registration naturally invalidates through object identity. No backend invalidation hook is required for static import-time schemas. Residual caution: entries are mutable dictionaries shared inside the backend process; this is safe only while nothing downstream mutates them, as the comment states. No current cross-trust mutation path found.

### #135 — detached brokered children — SECURE; already merged, no rollback

The PR changes only `CREATE_NO_WINDOW` to `DETACHED_PROCESS` in process creation (`pr-135.diff:5-16`). Stdio is still explicitly redirected through broker pipes; no new handle inheritance, shell, console attachment, or escape is introduced. Removing conhost reduces the attack surface/process count if anything.

### #136 — AgentTools as WinExe — SECURE; already merged, no rollback

Only the .NET output type changes (`pr-136.diff:5-13`). MCP remains stdin/stdout transported. A Windows GUI-subsystem binary with redirected stdio does not gain handles, shell capability, or a broader desktop trust boundary. No rollback concern.

### #141 — direct UTF-8 base64 decode — SECURE (open)

`GetBytesFromBase64()` replaces string allocation + `Convert.FromBase64String` (`pr-141.diff:63-74`). Malformed bodies are still rejected and decoded bytes remain owned by the host-side request path. No trust boundary change.

### #142 — streaming OCR input — SECURE (open), because end-to-end hash verification remains fail-closed

The PR replaces one frozen in-memory input with two streaming path passes (`pr-142.diff:78-110,152-170`). This is a real expansion of the race window for modification, but not a validation/execution split: the broker re-hashes exactly the bytes received over the pipe and refuses launch on mismatch (`OpenCodeBrokeredOcrExecutor.cs:157-168`); direct mode materializes and re-hashes before copying (`pr-142.diff:122-135`). A mid-transfer swap therefore causes rejection, not recognition of unverified bytes. When combined with #147's freeze-hold the race is mostly eliminated. Without #147, expect availability degradation under mutation but not integrity loss.

### #143 — streaming OCR output — SECURE (open)

Worker output remains untrusted data. Streaming into a copy file does not bypass the strict JSONL/output parser, which enforces byte budgets while streaming and rejects malformed, duplicate, unknown, or out-of-request pages (`pr143 branch:DocumentOcrPipeline.cs:539-558,574-605,637-676`). Failure cleanup deletes the temporary output copy (`DocumentOcrPipeline.cs:483-491`). No trust-boundary regression found.

### #144 — bounded WebView2 post backpressure — SECURE (open)

The gate blocks producers rather than mutating or sharing their payloads. It prevents unbounded cross-thread queued-message growth. The UI-thread bypass exists specifically to avoid self-deadlock (`pr-144.diff:102-130`). I found no trust-boundary crossing: the browser still receives serialized JSON strings; no executable or object reference crosses into WebView2.

### #145 — opportunistic SSE coalescing — SECURE (open), with correct buffer ownership

The coalescer reuses its internal frame buffer and explicitly requires consumers to copy/serialize inside the callback (`pr145 branch:OpenCodeResponseChunkCoalescer.cs:23-28`). The actual callback passes a span directly into `CreateOpenCodeResponseDataMessage`, which synchronously converts it to base64 inside `JsonSerializer.Serialize` (`desktop/Hub.Desktop/Interop/DesktopBridgeProtocol.cs`, `CreateOpenCodeResponseDataMessage`: converts `ReadOnlySpan<byte>` with `Convert.ToBase64String(data)`). Thus the mutable backing array is not retained by the WebView or SSE consumer after reuse. Bit-exact ordering is bounded by construction (`OpenCodeResponseChunkCoalescer.cs:29-56`). No cross-trust overwrite found.

### #146 — zero-copy egress body segments — SECURE (open), no recycled-buffer corruption found

In the pre-#150 codec each frame allocation is fresh per pipe read and never pooled: a new `byte[frameBytes]` is allocated and the payload is a slice of that private array (`origin/main:desktop/Hub.AgentIsolation/PipeFrameCodec.cs:76-85`). PR #146 stores those `ReadOnlyMemory<byte>` segments (`pr146 branch:OpenCodePipeBroker.Egress.cs:157-170`) and copies them exactly once into the final body at end-of-stream (`OpenCodePipeBroker.Egress.cs:793-809`). On drain/cancel the segment references are dropped (`878-884` in branch extraction). The pipe reader never writes into those arrays again, so neither the network executor nor web-permission parser can observe later overwritten data. No critical zero-copy trust violation found.

### #150 — exact-size pipe payload adoption — SECURE (open), no recycled-buffer corruption found

PR #150 makes the ownership precondition even clearer: header and exact-size payload are separate; the payload array is freshly allocated for each frame (`pr150 branch:PipeFrameCodec.cs:85-96`). `PipeFramePayload.Materialize` adopts the backing array only when the memory starts at offset zero and covers the entire array; otherwise it copies (`PipeFramePayload.cs:12-23`). Since arrays are never pooled/reused, adoption cannot expose later pipe data through an old reference. The unchanged request-path copy remains the correct caller-owned boundary as documented in the PR body. No rollback/blocking issue.

---

## 6. Consolidated security verdicts

| PR | Verdict-input | Security action |
|---|---|---|
| #147 document stream-once | **SECURE** | Mergeable from this boundary review; update stale README invariant and add file-sharing regression tests |
| #137 upload spool | **WEAKENS-BOUNDARY (limited)** | Do not merge without an explicit decision/fix for partial-spool lifetime and cleanup races; completed-file integrity itself is sound |
| #149 idle watchdog | **SECURE** | Keep opt-in; upstream v2.4.5 does not auto-repeat interrupted calls; document shutdown-admission race |
| #151 compaction tools strip | **IMPROVES-SECURITY** | Positive least-privilege hardening; revalidate against v2.4.5 migration |
| #134 schema cache | **SECURE** | No rollback |
| #135 detached spawn | **SECURE** | No rollback |
| #136 WinExe | **SECURE** | No rollback |
| #141 base64 decode | **SECURE** | No blocker |
| #142 OCR input streaming | **SECURE** | Hash end-to-end remains fail-closed; preferably land with #147 freeze semantics |
| #143 OCR output streaming | **SECURE** | No blocker |
| #144 WebView backpressure | **SECURE** | No blocker |
| #145 SSE coalescing | **SECURE** | Buffer reuse is correctly contained by synchronous serialization |
| #146 egress zero-copy segments | **SECURE** | No recycled-buffer overwrite; no blocker |
| #150 exact-size frame adoption | **SECURE** | No recycled-buffer overwrite; no blocker |

## 7. Highest-value follow-ups (not code fixes made here)

1. **PR #137:** make partial-spool cleanup deterministic on all error paths; serialize close/unlink with active writes; decide whether persistent-workspace fragments are acceptable; make startup sweep safe against newly created spools.
2. **Cross-cutting artifact chain:** document or close the pre-existing validate-source/copy-source/execute-copy window for the outer runtime. OCR already demonstrates the correct pattern: verify the copied tree that will actually execute (`OpenCodeBrokeredOcrExecutor.cs:412-419`).
3. **PR #147:** update `desktop/Hub.AgentTools/README.md:90` so the stated invariant matches the freeze-hold design, and encode the rename/delete/write sharing guarantees in tests.
4. **PR #149:** before any default enablement, add an integration test for a request arriving concurrently with the idle decision and confirm upstream's no-auto-repeat behavior remains present after the v2.4.5 migration.

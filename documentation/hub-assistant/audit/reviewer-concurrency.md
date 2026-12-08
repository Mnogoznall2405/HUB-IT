# Concurrency and lifecycle review — HUB-IT memory-optimization PRs

Reviewer role: independent concurrency/lifecycle audit. Scope: PR #137 (upload spool), #144 (WebView2 post backpressure), #145 (SSE coalescing), #146 (egress body segments), #147 (document stream-once/freeze-hold), #149 (AgentTools idle watchdog), and the interaction of #150 (exact-size pipe frame payloads) with #146.

Audit rule applied: PR bodies, measurements and green test counts were treated as claims, not evidence. I read the exact branch source and, where feasible, ran small reproduction harnesses. No product code was modified.

## Executive verdict matrix

| PR / claim | Verdict | Short reason |
|---|---|---|
| #137 memory improvement | **Not contradicted** | The single-threaded spool design plausibly removes the 2x heap copy. I did not re-measure memory because correctness failed first. |
| #137 “max 4 concurrent as before”, atomic completion, byte-identical upload | **REFUTED under concurrent requests** | Creation is check-then-act across `await`; I reproduced 8/8 concurrent first chunks accepted and a same-id creation race that loses bytes and orphans a spool file. Shared-handle writes/finalization are not serialized. |
| #144 bounded C# UI-queue depth | **CONFIRMED, narrow scope** | The gate really caps queued `SynchronizationContext` callbacks at 8 for non-UI producers. |
| #144 total WebView/renderer memory bound and ~350 KiB worst case | **PARTIALLY CONFIRMED / central premise not proven** | `PostWebMessageAsJson` is asynchronous. A slot is released immediately after the UI callback hands the string to WebView2 IPC, not after the renderer consumes it. Renderer/browser-process queuing remains outside the bound. |
| #144 shutdown/cancellation lifecycle | **PARTIALLY CONFIRMED; one additional race found** | Host disposal wakes waiters first, but request cancellation/session invalidation does not. A producer can remain parked after its request is canceled and can later post a stale message because currency is checked before blocking. |
| #145 bit-exactness, latency invariant, memory reuse safety | **CONFIRMED with caveats** | The pump flushes before every asynchronous wait and after loop exit. Serialization is synchronous. Cancellation/exception paths intentionally drop pending bytes, consistent with stale-request semantics. |
| #146 copy-count reduction for normal large frames | **CONFIRMED for allocation churn** | Segments are retained zero-copy and assembly is one exact-size copy. |
| #146 “×2 accounting exactly reflects peak” / aggregate memory bound | **REFUTED as an exact memory bound; absolute impact bounded indirectly** | ×2 payload accounting ignores per-frame array objects and segment-list slots. Fragmented small frames have a large per-frame overhead ratio and zero-length frames are completely unaccounted. The global 512 frames/s ingress cap and 15-minute lifetime prevent the multi-hundred-MiB worst case under default options, but tens of MiB can still live outside the asserted byte budget, and the invariant breaks if rate limits/options change. |
| #147 freeze-hold byte identity | **PARTIALLY CONFIRMED** | On Windows the hold is fail-closed against pre-existing or later writers and move/replace is denied while open. But this is conditional on the workspace write-once/reparse threat model; reparse validation remains check-then-act, and byte-oriented operations still materialize full files by design. |
| #149 default-off | **CONFIRMED** | Missing/invalid/non-positive env var disables the watchdog. In current production wiring the variable is not propagated at all. |
| #149 upstream v2.4.5 revival and exactly-once | **MOSTLY CONFIRMED** | A disconnected server is eligible for lazy revival (`retryAt:0` on drop/session-expired), and upstream deliberately does not resend interrupted/lost calls. |
| #149 “mid-request termination structurally impossible” | **REFUTED as stated** | There is a check-then-shutdown race before bytes are read or before `EnterCall`; the tracker uses wall-clock UTC, not a monotonic timestamp. In-flight calls are protected only after `EnterCall` actually runs. |
| #150 interaction with #146 | **Compatible, does not fix #146 accounting** | Exact-size payload allocation improves ownership shape and removes the five-byte header retention; it does not cap or account per-frame object overhead/segment count. |

## Highest-priority findings

1. **High — PR #137 has deterministic upload-creation and concurrency-limit races.** Two concurrent first chunks for one upload id create two spool files; the second map write hides the first, so bytes are lost and one open spool is orphaned. Eight concurrent distinct first chunks all received 204 despite the advertised limit of four.
2. **High — PR #137 does not serialize writes/finalization for one upload.** Multiple request tasks can write the same `FileHandle` concurrently; Node/Bun explicitly document concurrent `FileHandle.write` as unsafe. A final request can close/publish while another write is still in flight. The hardening loop fixes short writes only within one request, not inter-request ordering.
3. **Medium — PR #146 aggregate memory accounting is not the memory bound it claims to be.** Payload×2 ignores per-frame array objects and segment-list slots; empty frames are accounted as zero. The global ingress frame rate and stream lifetime indirectly bound the default worst case to tens of MiB rather than hundreds, and the pinned benign shim currently emits fixed 64 KiB slices, so the pathological shape requires a compromised/buggy shim or a future producer change. Still, the broker otherwise treats protocol peer behavior as a supervised boundary, and the claimed accounting invariant is false.
4. **Medium — PR #144 does not bound WebView2 IPC/browser-process memory.** It bounds only the managed synchronization-context queue. If the renderer is stalled but the UI thread is responsive, the gate is mostly bypassed by fast asynchronous IPC handoff.
5. **Medium — PR #144 request cancellation does not wake gate-blocked producers.** Only host disposal cancels the gate wait. This can park broker response-pump threads and then deliver stale messages after cancellation.
6. **Medium — PR #149 idle shutdown is race-prone and wall-clock based.** A request arriving after `IsIdleFor` but before/during `StopApplication` can lose the race; clock jumps affect idle timing. Current production wiring also gives no way to enable the feature.
7. **Medium/low — PR #147 freeze-hold is strong but not absolute.** It is valid only inside the workspace ownership/write-once/reparse assumptions. It should not be described as unconditionally “strictly stronger” than a memory snapshot.

---

# PR #137 — upload spool

## Exact concurrency entry point

Upload chunks are independent pipe API requests. In the applied shim (`artifacts/opencode/build/opencode-upstream/packages/server/src/pipe-shim.ts`):

- chunks are at most 64 KiB (`MaxChunkBytes`, line 35);
- up to 16 request streams can be active (`MaxActiveRequests`, line 36);
- `startRequest` creates an independent async task and calls `serve` without waiting for prior requests (lines 1343–1363);
- inbound frame parsing only starts those tasks (lines 1388–1390).

Therefore two upload chunks genuinely interleave at every `await` in `hub-documents.ts`. This is not hypothetical JavaScript reordering: each task yields at workspace lookup, file open, write, read, close, link and unlink.

## Finding 137-A — same-id creation race loses bytes and orphans a spool file

**Severity: high. Confidence: confirmed by execution.**

Relevant code in the exact hardened branch file (`packages/server/src/hub-documents.ts` as extracted at `C:/Temp/audit/prsrc/perf/upload-spool/applied/...`):

```ts
81  let upload = uploads.get(filename)
82  if (!upload) {
83    if (uploads.size >= 4) return failure(429)
84    const folder = await workspaceFolder("input")
87    const spool = path.join(folder, `.spool-${id}-${Math.random()...}.part`)
88    const handle = await fs.open(spool, "wx+")
89    upload = { handle, file: spool, size: 0, touched: now }
90    uploads.set(filename, upload)
91  }
```

This is check-then-act across two asynchronous operations. Every concurrent first chunk for the same id can observe `uploads.get(filename) === undefined`, pass the size check, create its own random spool and then execute `uploads.set`. The last setter wins. The earlier object remains open but unreachable.

### Reproduction actually run

I ran this direct Bun harness from an empty temporary working directory against the exact extracted post-PR file:

```js
import { hubDocumentRequest } from "file:///C:/Temp/audit/prsrc/perf/upload-spool/applied/packages/server/src/hub-documents.ts"
import fs from "node:fs/promises"

const enc = new TextEncoder()
const id = "a".repeat(32)
const call = (body, last) => hubDocumentRequest({
  path: `/api/hub-documents/upload?id=${id}&ext=pdf&last=${last}`,
  method: "POST",
  body: enc.encode(body),
})
const [r1, r2] = await Promise.all([call("%PDF-", "0"), call("AAAA", "0")])
console.log("initial statuses", r1.status, r2.status)
const rf = await call("END", "1")
console.log("final status", rf.status, await rf.text())
const names = await fs.readdir("input")
console.log("input names", names)
for (const name of names) {
  if (!name.startsWith(".spool-"))
    console.log(name, Buffer.from(await fs.readFile("input/" + name)).toString("latin1"))
}
console.log("spool leftovers", names.filter(x => x.startsWith(".spool-")))
```

Observed output:

```text
initial statuses 204 204
final status 200 {"path":"input/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf"}
input names [ ".spool-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-wp312wpkewq.part", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf" ]
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf %PDF-END
spool leftovers [ ".spool-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-wp312wpkewq.part" ]
```

Causal chain:

1. First chunk `%PDF-` and second chunk `AAAA` both pass creation before either `uploads.set`.
2. They create different random spool files.
3. One map entry is overwritten.
4. The write made through the losing handle is not in the surviving spool.
5. Final chunk `END` completes the surviving spool and returns 200.
6. Published file is `%PDF-END`; `AAAA` is silently absent.
7. The losing spool remains on disk with its handle unreachable. The periodic expiry scans only `uploads` (lines 33–36), so it cannot see this orphan. The startup sweep runs only at process start (lines 40–56).

This directly refutes the PR body claim “multi-chunk upload byte-identical to source” as a concurrent-system property. The owner test was sequential and therefore could not expose it.

Regression comparison: the pre-spool implementation in base patch `0003-hub-document-transfer.patch` accumulated `chunks` synchronously and performed `uploads.set(filename, upload)` before any `await` on the non-final path. JavaScript request tasks therefore could not interleave between creation check and insertion. The spool rewrite inserted `await workspaceFolder` and `await fs.open` in exactly that critical section, so this is not merely an inherited defect — the PR introduces the creation/limit interleaving even though it preserves the nominal constants.

## Finding 137-B — advertised four-upload concurrency limit is bypassable

**Severity: medium/high. Confidence: confirmed by execution.**

The same check-then-act window applies to distinct upload ids. Because all tasks check `uploads.size` before any of them reaches `uploads.set`, the limit is not enforced.

Executed harness:

```js
const calls=[]
for (let i=0;i<8;i++) {
 const id=i.toString(16).repeat(32).slice(0,32)
 calls.push(hubDocumentRequest({
   path:`/api/hub-documents/upload?id=${id}&ext=pdf&last=0`,
   method:"POST",
   body:enc.encode("%PDF-")
 }).then(r=>r.status))
}
console.log(await Promise.all(calls))
```

Observed:

```text
[ 204, 204, 204, 204, 204, 204, 204, 204 ]
```

All eight distinct uploads were accepted even though line 83 intends to reject at `uploads.size >= 4`. The pipe layer permits up to 16 concurrent request streams, so this is reachable in-process.

Impact: up to 16 open spool files/handles rather than 4; disk use and handle lifetime are no longer governed by the documented invariant. The old in-memory implementation may have had the same check-then-act shape; that does not make the PR’s “max 4 concurrent as before” claim true.

## Finding 137-C — shared-handle writes and finalization are not serialized

**Severity: high. Confidence: structurally confirmed; timing-dependent byte corruption not claimed as reproduced.**

After creation, every request for the same filename obtains the same object and then performs:

```ts
92   upload.size += input.body.length
...
101  let written = 0
102  while (written < input.body.length) {
103    const { bytesWritten } = await upload.handle.write(input.body, written, input.body.length - written)
...
107  if (last === "0") return new Response(null, { status: 204 })
...
109  const size = upload.size
111  if (size > 0) await upload.handle.read(head, 0, head.length, 0)
112  uploads.delete(filename)
113  await upload.handle.close().catch(() => {})
...
137  await fs.link(upload.file, target)
```

There is no per-upload promise chain, lock, state machine or write ordering. Node’s `fs/promises` documentation states that promise file operations use the threadpool, are not synchronized/threadsafe, and specifically: “It is unsafe to use `filehandle.write()` multiple times on the same file without waiting for the promise to be fulfilled.” The write here uses the implicit current file position (`position` omitted), making ordering especially implementation- and scheduling-dependent.

A fatal interleaving is:

1. Non-final chunk A and final chunk B are in flight concurrently for the same existing upload.
2. A increments `upload.size`, yields inside `handle.write`.
3. B increments `upload.size`, writes quickly, reads the head, deletes the map entry, closes the handle and hardlinks the file.
4. The deterministic target is now visible.
5. A’s write subsequently completes short, reorders relative to B, or fails because the handle is closed.
6. The published file no longer corresponds to the logical chunk sequence, while A/B can still return success depending on completion order.

The post-PR partial-write loop at lines 101–106 only loops within one request. It does not create mutual exclusion between requests.

### Reproducible deterministic test design

A deterministic test does not need to rely on threadpool timing. Instrument a copy of the module for test only:

1. Rewrite `const uploads = ...` to `export const uploads = ...` in the test copy.
2. Establish an upload with a first `%PDF-` chunk.
3. Capture `uploads.get(filename).handle` and monkey-patch/wrap its `write` method:
   - first non-final write waits on a manual promise;
   - final write proceeds immediately.
4. Start non-final A, then final B.
5. Wait for B to return 200 and for the deterministic target to exist.
6. Release A’s write and observe either a write-after-close error or bytes written after publication.
7. Compare target bytes/size with the logical sequence.

This is a valid lifecycle test because it controls only scheduling; it does not change the production code path under test.

## Finding 137-D — expiry/drop can close handles while requests still use them

**Severity: medium. Confidence: structural.**

Both the periodic expiry (lines 33–36) and per-request expiry (line 80) call `dropUpload`; `dropUpload` deletes the map entry, closes the handle and unlinks the spool (lines 26–30). A request that already captured the same object continues using it without any state check. Consequences include write-after-close, read-after-close, or completion failure depending on timing. Because there is no per-upload “closing/finalizing” state, cancellation/size-overflow cleanup has the same shape.

This is not merely a benign error path: the upload API can report failure for a client whose only fault was that another concurrent request or the expiry sweep won the race.

## Quota and accounting assessment

The final quota debit itself is synchronous once reached:

```ts
127 if (size > remainingUploadBytes) ...
131 remainingUploadBytes -= size
```

There is no `await` between the check and subtraction, so two tasks cannot interleave exactly there. The refund paths after link/finalize failure (lines 139–140 and 152–156) are also visible. I therefore do **not** claim a simple quota check/debit race.

However:

- in-progress spool bytes are not reserved against `remainingUploadBytes` at all;
- the four-upload creation limit is bypassable (137-B);
- concurrent finalization of the same logical upload can make quota outcomes dependent on which hardlink wins, because both tasks use the same aggregate `upload.size` and one refunds after `EEXIST`;
- `remainingUploadBytes` remains a process-lifetime consumption counter, not a current-disk-usage counter.

Given the enforced invariant would have been at most 4 × 8 MiB = 32 MiB of in-progress spool data versus a 64 MiB completed-upload budget, the most important failure is not a simple arithmetic overflow but the collapse of the concurrency/lifecycle invariants that the accounting assumes.

## Publish visibility and cleanup

For a **single, serialized** upload, the hardlink design does provide atomic visibility at the deterministic name: the random spool is closed before `fs.link`, and the target either exists or does not. I do not dispute that narrow property.

That property does not survive concurrent requests for the same upload id, because the bytes being linked are not a well-defined completed sequence. Also, dot-prefixed spool files are still files inside the workspace while the upload is active; they are not exposed through the download endpoint, but “invisible” should not be interpreted as a filesystem security boundary against other workspace-capable tools.

Startup-sweep lifecycle concern: the sweep is fire-and-forget at module load (lines 40–56) and is not synchronized with request acceptance. Its comment says no upload can be in flight “at process start”, but that is not the same as no upload being in flight by the time the asynchronous `readdir`/`unlink` operations execute. A first upload that starts immediately after module load can create a young `.spool-*` while the sweep is still scanning; the hardened no-age-check logic can then unlink that active spool. I verified on this Windows/Bun/Node environment that `fs.unlink` of an open `wx+` file succeeds, subsequent writes to the already-open handle succeed, the path disappears, and a later `fs.link` fails with `ENOENT`; thus the likely result is a spurious upload failure rather than silent partial publication. I did not reproduce the exact startup interleaving in 20 uninstrumented attempts even with 4,000 filler files, so treat this as a structural race requiring an instrumented scheduler or a sweep barrier test, not as an observed failure. The same concern applies a fortiori if two live shim processes can ever share one workspace; persistent-session locking may normally prevent that deployment shape.

## Required lifecycle invariant for any fix

The upload state transition must be atomic before the first yield. At minimum: one canonical per-upload state object, creation/insertion serialized, all writes ordered through one promise chain or mutex, exactly-one finalizer, terminal states (`writing`, `finalizing`, `completed`, `failed`, `expired`), and close/unlink only after all captured writers have finished. Tests must run concurrent requests, not only sequential chunk loops.

---

# PR #144 — WebView2 post backpressure

## What is actually bounded

`BoundedUiPostGate` (`desktop/Hub.Desktop/Interop/BoundedUiPostGate.cs`) captures the UI thread id at construction (line 29), bypasses the gate on that thread (lines 49–55), and makes other producers synchronously wait at line 59:

```cs
59 _slots.Wait(_disposed.Token);
```

A slot is released only inside the posted UI callback’s `finally` (lines 70–80). `DesktopBridgeHost` constructs it with `maxOutstandingPosts: 8` (`DesktopBridgeHost.cs:89`), funnels OpenCode posts through it (`PostOpenCodeMessage`, lines 410–423), and disposes it before instance/broker teardown (lines 117–132).

Thus the narrow owner claim is true: **at most eight not-yet-executed managed UI callbacks** can accumulate through this gate. The regression test with a manually stalled synchronization context measures exactly that managed queue.

## Finding 144-A — renderer/browser-process memory is outside the bound

**Severity: medium. Confidence: confirmed by API semantics.**

The end of the UI callback is not end-to-end delivery. `PostOpenCodeMessageOnUiThread` calls `_core.PostWebMessageAsJson(json)` (`DesktopBridgeHost.cs:426–435`). Microsoft’s WebView2 documentation states: “The message is sent asynchronously. If a navigation occurs before the message is posted to the page, the message will not be sent.”

Therefore this sequence is expected when the renderer is stalled but the UI thread itself remains responsive:

1. UI callback runs quickly.
2. `PostWebMessageAsJson` hands the message to WebView2’s asynchronous IPC machinery.
3. Callback returns; slot releases.
4. Producer immediately posts the next chunk.
5. The managed gate never sees a deep queue, while browser-process or WebView2 IPC memory can continue growing.

The PR body’s “renderer busy ⇒ whole response piles in the synchronization queue” causal chain is therefore not established. The measured test stalled a .NET `SynchronizationContext`, not the Chromium renderer. The “~21 MiB queued for one 8 MiB response” figure may describe a busy UI thread scenario, but the source cited in the memory document is static code, not a renderer-stall measurement. The gate’s real benefit is bounding managed UI-thread backlog; it should not be represented as a total WebView2/browser memory bound.

The window also is not byte-counted. The nominal ~350 KiB calculation covers 8 × worst-case ordinary 16 KiB chunk envelopes. Permission snapshots can be larger (the pump uses a 128 KiB binary cap upstream), and each blocked producer already owns a serialized JSON string while waiting outside the semaphore. Those extra strings are bounded indirectly by active stream count, but not by the eight slots themselves.

## Finding 144-B — cancellation does not wake gate-blocked producers; stale post can follow

**Severity: medium. Confidence: structural.**

The wait token is only `_disposed.Token` (`BoundedUiPostGate.cs:59`). It is canceled by host disposal (line 34), not by per-request cancellation, instance switching, logout-like state invalidation or stream cancellation.

`PostMessageForRequest` checks request currency before entering the post path (`DesktopBridgeHost.cs:1839–1844`):

```cs
if (IsRequestCurrent(key))
{
    PostMessageIfAlive(json);
}
```

But the producer can then block inside the gate for an unbounded time while the UI is stalled. During that wait:

1. the request can be canceled or become non-current;
2. `stream.Cancel()` can complete;
3. the gate waiter remains asleep because no host disposal occurred;
4. when a slot eventually opens, the already-created JSON is posted without rechecking `IsRequestCurrent`;
5. the UI callback checks only host disposal and trusted source (`PostOpenCodeMessageOnUiThread`, lines 426–435), not the request key.

Result: canceled/obsolete response data can be delivered late, and canceled pumps can occupy threadpool threads for the duration of a UI stall. This is a lifecycle regression introduced or amplified by converting fire-and-forget posting into a blocking producer wait.

Host disposal ordering itself is good: `DesktopBridgeHost.Dispose` disposes the gate first at line 120, before `_openCodeInstances?.Dispose()` and before the bounded synchronous broker disposal wait at lines 126–132. I confirmed the owner’s shutdown-order claim for full host teardown. The gap is everything short of full host disposal.

## Synchronous-wait/deadlock assessment

The UI-thread bypass by managed thread id is necessary and the branch correctly fixed the original synchronization-context identity weakness. Construction sites are UI-window code paths (`MainWindow.xaml.cs`, `MailComposeWindow.xaml.cs`, `SecondaryHubWindow.xaml.cs`), and the host manipulates WebView2 objects in the same constructor, so the captured id is plausibly correct in production.

I did not find a self-deadlock of the UI thread through the gate. The remaining cost is deliberate blocking of producer/threadpool threads. That is the intended backpressure mechanism, but it needs cancellation tokens tied to request/host lifecycle and an owner-approved bound on how many pump threads may park.

## Composition with #145

There is no destructive interaction. #145 creates fewer, larger data posts, so the slot window is spent on useful payload rather than per-token envelope overhead. Per-producer ordering remains sequential because each pump posts synchronously in its own loop.

Composition caveats:

- the coalescer adds one bounded 16 KiB scratch buffer per active streaming response pump;
- a gate wait can occur while a partial coalesced remainder exists, but that is the intended backpressure state, not added network latency in the absence of backpressure;
- both PRs share the stale-request race described above because currency is checked before the blocking post, not inside the UI callback.

## Reproducible lifecycle test design

1. Install a manual synchronization context that never drains.
2. Fill all eight gate slots from a producer associated with request R.
3. Start a ninth post for R and prove the producer is blocked.
4. Cancel/invalidate R without disposing the host.
5. Assert the ninth producer remains blocked (demonstrating the missing cancellation path).
6. Release one UI callback.
7. Assert the ninth stale R message reaches the posted callback even though R is no longer current.
8. Dispose the host in a variant test and assert all remaining waiters wake — this variant should pass and demonstrates why host teardown alone is insufficient.

---

# PR #145 — SSE coalescing

## Confirmed invariants

The branch pump (`desktop/Hub.Desktop/Interop/DesktopBridgeHost.cs`, sse-coalescing branch) uses:

- `TryRead` only for chunks already queued (lines 1546–1549);
- append/coalescing inside the drain loop (lines 1565–1569);
- `FlushCoalesced()` before the next `WaitToReadAsync` (line 1572);
- `FlushCoalesced()` after loop exit (line 1575).

This establishes the zero-added-latency invariant for normal streaming: a partial frame is not held across an asynchronous network wait.

`DesktopBridgeProtocol.MaximumOpenCodeResponseChunkBytes` is 16 KiB (line 177). `CreateOpenCodeResponseDataMessage` synchronously performs `Convert.ToBase64String(data)` inside `JsonSerializer.Serialize` (lines 461–474 in the branch file). Consequently the coalescer’s reused frame memory is fully encoded into a new immutable string before the post call returns. The owner’s memory-reuse safety claim is confirmed for the current implementation.

Permission processing still runs per original chunk before coalescing (lines 1556–1564), so chunk-boundary-independent SSE permission detection is not altered.

## Caveats and lifecycle observations

- The early stale-request return inside the drain loop (lines 1550–1554) does not flush pending coalesced bytes. That is correct for cancellation semantics but means “flush-before-await” is not universal on cancellation/error exits. It should be documented as intentional, not accidental.
- Any future change that makes message creation asynchronous, deferred, or zero-copy over the coalescer buffer invalidates the memory-reuse proof. The proof depends on synchronous base64 materialization at `CreateOpenCodeResponseDataMessage`.
- Coalescing changes the granularity at which #144 backpressure is applied. This is beneficial for memory/envelope overhead, but a blocked full-frame post can leave a partial remainder in the coalescer. That is inherent and bounded; it is not a conflict.

Verdict: the core owner claims are confirmed, subject to those documented invariants.

---

# PR #146 — egress body segments, and interaction with #150

## What #146 actually does

In `desktop/Hub.AgentIsolation/OpenCodePipeBroker.Egress.cs`:

- each accepted data frame payload is retained directly in `streamState.BodySegments` (line 167);
- payload bytes and `payload * 2` accounting are added at lines 168–170;
- at end, `AssembleFinalBody()` runs while still under the broker `_sync` lock (line 234);
- segments are then dropped (line 235);
- `AssembleFinalBody` allocates exactly `BodyBytes` and copies each segment once (class implementation around lines 793–820 in the same branch file).

For ordinary large frames this does remove the old `MemoryStream` geometric copies plus final `ToArray`. I agree with the narrow allocation-churn direction of the owner measurement.

However, the owner-reported measurement shape is not production-shaped: the PR body says “6 MiB body in 24×256 KiB frames”, while the broker rejects egress data frames above 64 KiB (`OpenCodePipeBrokerOptions.cs:80` and the check at `OpenCodePipeBroker.Egress.cs:147–151`) and the shim slices at 64 KiB. A real 6 MiB body is about 96 frames, not 24. This does not reverse the copy-elimination conclusion, but the exact bytes/op numbers should not be treated as measured production evidence without rerunning at the enforced frame size.

## Finding 146-A — ×2 payload accounting is not a memory bound

**Severity: medium. Confidence: confirmed by measurement plus code inspection; absolute impact bounded indirectly under default options.**

The accounting unit is only:

```csharp
var accountingBytes = checked(frame.Payload.Length * 2L);
```

It ignores:

- the managed array object retained for each frame;
- the five-byte frame header overhead when the payload is a slice of the whole-frame allocation (pre-#150 shape);
- the `ReadOnlyMemory<byte>` slots in the `List` backing array;
- list growth slack and resize churn;
- zero-length frames entirely (`0 * 2 == 0`).

I measured allocation cost with a release .NET 8 x64 harness that repeatedly retained `new byte[payload]` as `ReadOnlyMemory<byte>` in a `List`:

```text
payload=0     allocatedPerSegment=65.95
payload=1     allocatedPerSegment=73.95
payload=16    allocatedPerSegment=81.95
payload=1024  allocatedPerSegment=1089.96
payload=65536 allocatedPerSegment=65602.11
```

These are allocation-churn numbers, including geometric list backing-array growth. Retained steady-state overhead is lower after garbage collects the resized-away arrays, but each segment still requires a backing array object plus a list slot. For a 1-byte payload, the array object alone is already tens of bytes, while accounting is only 2 bytes.

Concrete shape permitted by the current checks:

- default per-request body cap: 6 MiB (`OpenCodePipeBrokerOptions.cs:78`);
- aggregate accounting cap: 16 MiB (`:79`), i.e. 8 MiB payload at ×2;
- maximum data frame payload: 64 KiB (`:80`), but **no minimum**;
- no segment/frame-count cap in `HandleEgressRequestData` lines 147–171;
- a global ingress allowance of 512 frames and 32 MiB per one-second window (`OpenCodePipeBrokerOptions.cs:84–86`), enforced for every shim-to-host frame in `OpenCodePipeBroker.cs:335–354`;
- maximum egress stream lifetime of 15 minutes (`OpenCodePipeBrokerOptions.cs:82`).

The indirect rate/lifetime cap matters. With default options a malicious peer can send at most about 512 × 900 = 460,800 frames during one maximum lifetime window. A 6 MiB body cannot actually be transmitted as 1-byte frames within that window. The worst small-frame shape is therefore roughly hundreds of thousands of tiny frames, not millions: even so, 460,800 one-byte segments are accounted as only ~0.88 MiB while retaining on the order of 20–25 MiB in array objects plus list slots (before GC/resize effects). Zero-length frames are worse in accounting terms: they can grow segment count while adding no accounted bytes at all. This is materially outside the claimed byte budget, although it is not the multi-hundred-MiB worst case that would exist without the ingress frame-rate cap.

`EgressRequestEnd` explicitly rejects nonempty end payloads (lines 195–198), but no equivalent rejection exists for empty data frames. The protocol does not appear to forbid them.

Reachability caveat: the current pinned benign shim slices egress bodies in fixed 64 KiB pieces and does not emit empty data frames for empty body chunks. Consequently this amplification is not triggered merely by a large or adversarial HTTP body; it requires a compromised/buggy shim, a future producer that forwards smaller transport chunks, or another implementation of the same pipe protocol. That lowers immediate exploitability, but not the correctness problem: the broker deliberately treats the shim as a supervised peer and makes many other protocol deviations fatal, so a memory-limit invariant should not depend on the peer voluntarily choosing large frames. The indirect ingress bound is also an implementation coupling rather than an explicit segment-memory contract, and it changes if the rate/lifetime options are relaxed.

## Finding 146-B — assembly under `_sync` can block frame dispatch for large bodies

**Severity: low/medium. Confidence: structural.**

`streamState.FinalBody = streamState.AssembleFinalBody()` executes inside `lock (_sync)` at line 234. For a 6 MiB body this is a managed memory copy of 6 MiB performed while the broker-wide synchronization lock is held. It is not a deadlock by itself, but it can add a latency spike to unrelated control/data handling that uses the same lock. This is not a reason to keep the old copies; it is a lifecycle/scheduling cost the PR did not mention.

## Interaction with #150

Pre-#150 `PipeFrameCodec.ReadAsync` allocated one exact whole-frame array (`new byte[frameBytes]`) and returned `body.AsMemory(5)`. Thus retained egress segments also retained the five-byte header prefix in the same array — a small constant overhead, not a whole pooled buffer. #150 changes the codec to read the five-byte header separately and allocate the payload exact-size, enabling zero-copy adoption through `PipeFramePayload.Materialize`.

Composition assessment:

- No ownership conflict: frame payloads are fresh per read in both shapes.
- #146 does not need `Materialize` while it retains `ReadOnlyMemory<byte>` segments; zero-copy retention is already valid.
- #150 reduces the retained overhead by the five header bytes per frame and makes the backing shape cleaner.
- #150 does **not** solve 146-A. Exact-size small arrays still have object overhead; zero-length arrays still exist; segment count is still unbounded.

---

# PR #147 — document stream-once and freeze-hold

## Confirmed mechanism

`LoadDocumentAsync` (`desktop/Hub.AgentTools/Documents/DocumentToolService.cs:1157–1199`):

- opens a hold using `_workspace.OpenRead(file)` at line 1169;
- incrementally hashes in 80 KiB chunks at lines 1172–1180;
- verifies total length at lines 1182–1185;
- stores the open hold in `LoadedDocument` at lines 1187–1193;
- `LoadedDocument.Dispose` closes that hold (line 1246).

`AgentWorkspace.OpenRead` uses `FileAccess.Read` plus `FileShare.Read`. Workspace output writes are write-once temp-file + `File.Move(... overwrite:false)`. Reparse points are rejected for the workspace root and each existing path component.

I checked the consumer surface. `LoadDocumentAsync` call sites use `using`; `LoadOfficeDocumentAsync` intentionally returns ownership and disposes on validation failure. Its callers use `using`. I did not find an obvious missing dispose among the ten load sites.

## Empirical Windows sharing results

I ran focused .NET harnesses on Windows:

1. While a freeze-hold-style reader (`FileAccess.Read`, `FileShare.Read`) was open, move/replace onto the same path was denied (“Access to the path is denied”).
2. Renaming the immediate parent directory while it contained the open freeze-hold file was also denied in my harness (`IOException`, access denied). This matters because parse passes reopen by path; simple parent-directory substitution did not bypass the hold in the tested Windows configuration.
3. A writer opened **before** the freeze hold could not coexist with it: attempting to open the freeze hold failed with `IOException` (“being used by another process”). This is fail-closed behavior. The reason is Windows sharing compatibility in both directions: the new reader’s `FileShare.Read` does not permit the already-existing write access.
4. A later writer is likewise denied once the hold exists.

Therefore, if the freeze open succeeds, ordinary in-place writers cannot subsequently coexist through normal Windows file opens. This substantially supports the byte-freeze claim for the write-once workspace threat model.

## Residual threats and scope limits

The claim “strictly stronger than the previous snapshot design” is too broad.

1. **Reparse TOCTOU.** `AssertNoReparsePoints` walks the path before use, but the path components are not pinned or rechecked on every reopen. A local attacker able to mutate the workspace directory tree could swap a component after validation. The ownership lock proves process ownership of a lock file; it does not ACL-freeze the directory tree against the host user or another privileged process. This may be outside the intended threat model, but then the claim should say so.
2. **Hardlinks/provenance.** Hardlink manipulation cannot mutate the frozen bytes while the hold exists, but the design does not prove provenance of the bytes that were already hardlinked into the workspace before the operation. Byte identity is not byte trustworthiness.
3. **Reopen identity is indirect.** Parse passes reopen by path. The hold makes ordinary modification/replacement fail while open, so this is strong on Windows, but there is no independent same-file-object check (for example file index/volume comparison) protecting against exotic filesystem/reparse behavior.
4. **Not all operations are streaming.** Byte-oriented paths still call `ReadAllBytes`: Office runtime handoff/base64 (`DocumentToolService.Office.cs` lines 49, 93, 160, 184, 243), EML attachment embedding (`Email.cs:195`), and PdfSharp import (`Pdf.cs:247`). That is explicitly acknowledged by the owner, but it means “stream document loads” is not a universal memory invariant.
5. **Operation duration.** Freeze lifetime is correct only because every caller disposes `LoadedDocument` at the end of the operation. Any future fire-and-forget or cached payload would both leak a handle and deny legitimate workspace replacement longer than intended.

Overall verdict: the core mechanism is sound and probably stronger **within the documented workspace write-once/non-reparse/local-process-exclusion threat model**. It is not an unconditional OS-level proof outside that model.

## Reproducible security tests worth adding

- Freeze-hold open succeeds; concurrent `FileMode.Open` write open is denied.
- Freeze-hold open succeeds; `File.Move` replacement onto the path is denied.
- Pre-existing writer with any write access causes freeze open to fail (fail-closed), never silently reads changing bytes.
- After `LoadedDocument.Dispose`, replacement becomes possible, proving no handle leak.
- A multi-pass parser operation records identical SHA-256 for every reopen while a background writer continuously attempts write/replace and is denied.
- If reparse attacks are in scope: swap a directory component after initial validation and assert reopen fails closed rather than following the new reparse point.

---

# PR #149 — AgentTools idle watchdog

## Default-off claim

Confirmed in `desktop/Hub.AgentTools/Program.cs:58–60`: the watchdog is constructed only if `AgentToolsIdleWatchdog.ParseIdleWindowMinutes(Environment.GetEnvironmentVariable("HUB_AGENTTOOLS_IDLE_SHUTDOWN_MINUTES"))` returns a value. `ParseIdleWindowMinutes` (`AgentToolsIdleWatchdog.cs:59–80`) returns null for absent, unparsable, non-finite, non-positive and over-one-week values.

Important deployment caveat: I found no production propagation path for this variable. `OpenCodeBrokerSession` builds a fresh environment and the base init allowlist contains only `HOME`, `USERPROFILE`, `TEMP`, `TMP`, and XDG variables (`OpenCodeBrokerSession.cs:63–70`). Optional additions are OCR variables and `HUB_EXA_MCP_ENDPOINT` (around lines 225–238). `HUB_AGENTTOOLS_IDLE_SHUTDOWN_MINUTES` is neither set nor allowlisted. Upstream stdio spawn uses `extendEnv: true` (`packages/core/src/mcp/stdio.ts:105–110`), but that extends only the shim process environment; since the variable never enters the shim environment, it does not reach `Hub.AgentTools.exe`.

Thus default-off is true — in fact the feature appears impossible to enable in the normal production launch path until the deliberate enablement/config plumbing lands. Manual unit/test launches can still enable it.

## In-flight protection — what is true

`BoundedMcpInputStream` records activity for every nonempty input read (`BoundedMcpInputStream.cs:62–67`). `McpCallToolSerializationFilter` enters the activity tracker only after acquiring the serialization gate, then exits in `finally`:

```csharp
await _gate.WaitAsync(cancellationToken);
_activity?.EnterCall();
try { return await next(request, cancellationToken); }
finally { _activity?.ExitCall(); _gate.Release(); }
```

`IsIdleFor` returns false whenever `_inFlightCalls != 0` (`AgentToolsActivityTracker.cs:38–45`). Therefore a call that has entered the filter is protected for the duration of tool execution, including long OCR work. The owner is right that the in-flight counter is load-bearing.

## Finding 149-A — check-then-shutdown race before/around request dispatch

**Severity: medium. Confidence: structural.**

`RunOnceAsync` performs:

```csharp
31 await Task.Delay(_checkInterval, ...)
32 if (!_tracker.IsIdleFor(_window)) return false;
37 await initiateShutdown()
```

There is no recheck and no synchronization with MCP message dispatch. A request can arrive:

- in the OS pipe but not yet have been read by `BoundedMcpInputStream`, so no activity is recorded;
- after `IsIdleFor` returns true but before `initiateShutdown`;
- after being read but before the request filter calls `EnterCall`.

In all three windows the watchdog can initiate shutdown even though a request is logically arriving. Byte-level activity makes the window small for normal minute-scale timeouts, but it does not remove it. The configured parser accepts tiny positive fractional-minute values, and scheduling delays can be nonzero even for ordinary windows.

Once `StopApplication` starts, the host does not have a documented exactly-one ownership transfer for the racing request. Depending on timing the request may fail as connection closed, never execute, or execute while shutdown is in progress. This is not silent duplication — upstream avoids duplication — but it is not “mid-request termination structurally impossible” either. The accurate claim is narrower: termination cannot be initiated by the watchdog while `EnterCall` has already incremented the counter, because `IsIdleFor` checks it.

## Finding 149-B — idle time uses wall-clock UTC, not a monotonic clock

**Severity: medium/low. Confidence: confirmed by code.**

`AgentToolsActivityTracker` stores `_timeProvider.GetUtcNow().Ticks` at lines 19 and 24 and subtracts those ticks at line 45. `TimeProvider.System.GetUtcNow()` is wall-clock UTC, not the monotonic `GetTimestamp`/`TimestampFrequency` API.

Consequences:

- clock moves backward: idle shutdown delayed;
- clock moves forward: process may shut down earlier than the configured idle window;
- manual-clock tests do not prove production monotonic behavior because the production abstraction point is still wall-clock based.

This is especially relevant for a watchdog whose only purpose is elapsed-time measurement.

## Upstream v2.4.5 revival and exactly-once verification

I inspected the upstream source under `C:/Temp/oc-build245/packages/core/src/mcp/`.

Relevant facts:

- `ensureReady` invokes `revive` when the lifecycle has retry state (`mcp/index.ts:618–622`).
- `connected` awaits initial startup then calls `ensureReady` (`:624–628`).
- `revive` starts the connection only when the retry deadline has passed (`:662–667`).
- connection `drop` sets retry state `{ failures: 0, retryAt: 0 }` (`:772–783`), so a graceful disconnect is immediately eligible for lazy revival.
- the session-expired path also sets `{ failures: 0, retryAt: 0 }` (`:941–947`).
- stdio local transport spawns the child at connection start (`stdio.ts:100–115`).
- `callTool` maps `ReplyLostError` and `RequestInterruptedError` to errors explicitly saying the call may already have run and OpenCode did not repeat it (`mcp/index.ts:1361–1401`).

So the owner’s core upstream claims are mostly confirmed: tools can remain visible through retained state, a later request can revive a stopped local server, and exactly-once is preserved by failing rather than resending uncertain calls.

Caveat: a request that loses the shutdown race before it is ever sent is not protected by exactly-once semantics; it simply fails or is never accepted. That may be acceptable if the host reconnects and the model retries deliberately, but it should be described as a failed call requiring explicit retry, not as transparent losslessness.

---

# Cross-PR composition assessment

## #144 + #145

Compatible and mutually reinforcing for managed queue pressure. #145 reduces post count; #144 bounds managed outstanding posts. Neither solves renderer-internal queuing. Both share the stale-request-after-blocking lifecycle gap.

## #146 + #150

Compatible allocation-shape changes. #150 makes payloads exact-size and adoption cleaner; #146 already retained memory zero-copy. No double materialization is introduced. #150 does not repair fragmented-frame memory accounting.

## #137 + the rest

#137 is independent in memory intent but currently lacks the per-upload concurrency state machine that every other lifecycle claim implicitly requires. It should not merge until concurrent same-id/distinct-id tests are part of the regression suite.

## #147 + #149

When #149 is enabled, a long OCR/document operation is protected only after `EnterCall` begins. Once the process does go idle and exits, document freeze holds die with the process. That is safe for consistency, but revival cost is paid on the next document call. The clock/race issues above determine whether the shutdown decision itself is trustworthy.

---

# Recommended evidence bar before merge

I am not making code changes in this audit, but I recommend the following merge blockers/gates:

1. **Block #137** until concurrent creation, write ordering, exactly-one finalization, expiry/cancellation interaction and concurrency-limit tests pass. Include the deterministic harness above or an equivalent instrumented scheduler.
2. **Recast #144’s claim** as “bounded managed synchronization-context backlog” unless a WebView2 IPC delivery acknowledgement/backpressure signal exists. Add the cancellation-during-blocked-post test.
3. **Fix or re-scope #146 accounting** before relying on it as a memory bound: either account per-segment overhead plus payload/copy peak, impose a segment-count/minimum-fragment policy, or document that the cap is byte-accounting only and not memory. Fragmented-frame benchmarks should be part of evidence.
4. **Keep #145** if its invariants are documented and future serializer assumptions are captured in tests.
5. **Accept #147 only with narrowed threat-model language** and handle-lifetime/share regression tests; clarify that byte-oriented conversions still materialize by design.
6. **Do not claim production enablement for #149 yet.** Wire configuration deliberately in the later enablement PR, switch elapsed measurement to monotonic time, and synchronize shutdown with request dispatch or recheck activity immediately before a point-of-no-return.

---

# Commands and artifacts used for independent checks

- Read exact branch source with `git show origin/perf/...` in `C:/Project/HUB-IT-assistant-readiness`.
- Ran Bun 1.4.4 harnesses under `C:/Temp/audit/spool-race-test` and `C:/Temp/audit/spool-limit-test` against the exact extracted hardened `hub-documents.ts`.
- Ran a release .NET 8 allocation harness under `C:/Temp/audit/memmeasure` using the repository-local SDK.
- Ran Windows file-sharing harnesses under `C:/Temp/audit/fshareresults`, including pre-existing-writer and parent-directory-rename cases.
- Ran open-file unlink/link probes under `C:/Temp/audit/unlink-open-test` and startup-sweep race attempts under `C:/Temp/audit/spool-startup-race` (the exact startup interleaving was not reproduced in 20 uninstrumented attempts; the unlink/open behavior was confirmed).
- Consulted Microsoft WebView2 `CoreWebView2.PostWebMessageAsJson` documentation; the remarks state that the message is sent asynchronously.
- Consulted Node.js `fs/promises` documentation; it states that promise file operations are not synchronized/threadsafe and concurrent `FileHandle.write` use without waiting is unsafe.

No repository files were modified by this review.

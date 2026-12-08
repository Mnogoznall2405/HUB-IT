# Integration branch test results (audit item 4)

## Merge matrix — sequential order: 148,137,141,142,143,150,146,144,145,147,149,151,139,140

| PR | result |
|---|---|
| #148 readiness-soak | CLEAN |
| #137 upload-spool | CLEAN |
| #141 ipc-base64-decode | CLEAN |
| #142 ocr-input-streaming | CLEAN |
| #143 ocr-output-streaming | CLEAN |
| #150 pipe-frame-copies | CLEAN |
| #146 egress-body-copies | CLEAN |
| #144 webview-post-backpressure | CLEAN |
| #145 sse-coalescing | CLEAN |
| #147 document-stream-once | CLEAN |
| #149 agenttools-idle-watchdog | CLEAN |
| #151 compaction-tools-strip | CLEAN |
| #139 ledger | CLEAN |
| #140 upstream-245-migration | **CONFLICT**: artifact-manifest.json (UU), HUB_ASSISTANT_MEMORY_OPTIMIZATION.md (UU) |

All optimization PRs compose cleanly against each other in the above order — the only
conflict surface is the v2.4.5 migration, and only in metadata files (manifest + ledger),
never in code. Verified mechanically on branch audit/integration-test (throwaway).

## CRITICAL — the real integration risk is NOT the textual conflict (owner's concern confirmed)

#140 does NOT touch `desktop/opencode-shim/upstream-patches/v2.4.2/*` at all — it ADDS a
parallel `v2.4.5/` patch chain (shim: 10+ patches, GUI: 17+ patches) and re-pins the
manifest to it. Content verification of `v2.4.5/0003-hub-document-transfer.patch` inside
pr-140.diff shows NONE of the spool redesign markers (`.spool-`, `dropUpload`,
`bytesWritten` partial-write loop, startup sweep): the ported patch is the PRE-SPOOL
buffered-chunks design. Consequences:

1. If #137 merges first and #140 second: resolving the manifest conflict by taking #140's
   version silently REVERTS the entire spool architecture plus its hardening fixes —
   the exact "потеря исправлений при переносе патчей 2.4.3→2.4.5" scenario, and the patch
   files themselves never conflict (different directories), so git gives no additional
   warning beyond the manifest/ledger hunks.
2. If #140 merges first: #137 and #151 patch content lands in the v2.4.2 chain, which the
   post-#140 manifest no longer references — dead fixes, same loss, plus a textual manifest
   conflict.
3. #151's patch 0009 has no v2.4.5 counterpart in #140 either way.

Required resolution protocol (whichever order is chosen): before #140 may merge, its
`v2.4.5/0003` must be re-ported from the CURRENT hardened/spooled v2.4.2/0003 (if #137 is
accepted), and any accepted v2.4.2-chain additions (0009 compaction etc.) must be ported
into the v2.4.5 chain with fresh hashes, then the official kit rebuilt and re-pinned.
This is a mandatory gate, not a optional cleanup: textual merge tools cannot detect the
regression because the chains live in disjoint directories.

Secondary observation: #140's GUI chain alone is 17 patches — a major maintenance surface
feeding the simplification review.

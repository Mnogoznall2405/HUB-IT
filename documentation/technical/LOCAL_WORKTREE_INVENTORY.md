# Local worktree inventory (2026-12-05, integration RC audit)

Snapshot of `C:\Project` worktrees for the HUB-IT repository family. Nothing
has been deleted; per owner instruction no directory may be removed until
completeness of the integration is confirmed and restoration is possible.

Legend: dirty-src = uncommitted entries excluding bin/obj/node_modules/dist/
artifacts/log noise. Branch `HEAD` = detached worktree.

| Worktree | Branch | dirty-src | Disposition |
|---|---|---|---|
| HUB-IT-main | perf/my-files-v2 | 374 | OWNER ACTIVE WORKSPACE - frozen by instruction, never touched by integration |
| HUB-IT-a11-integration | fix/a11-release-integration | 132 | separate a11 release train, outside assistant scope - owner adjudication |
| HUB-IT-a10-rel | feat/a11-ai-intelligence | 129 | separate a10/a11 feature train, outside assistant scope - owner adjudication |
| HUB-parity-main | (detached) | 30 | parity stand workspace - owner adjudication |
| HUB-IT-ocr-int | feat/native-ocr-hub-integration | 29 | OCR source line: committed content integrated in RC; dirty files are local experiments/fixtures - spot-review before any cleanup |
| HUB-IT-oc2-gui | feat/oc2-opencode-gui-embedding | 8 | GUI source line: committed content integrated; dirty files minor |
| HUB-IT-ocr-research | research/native-ocr-windows | 6 | research workspace; harvestable artifacts already copied into RC acceptance fixtures |
| HUB-IT-chat-rust-v2 | research/chat-rust-v2 | 5 | rust research line, outside assistant scope |
| HUB-IT-my-files-selection | (detached) | 5 | detached experiment |
| HUB-IT-stand-a | (detached) | 4 | acceptance stand workspace |
| HUB-IT-a11-base | (detached) | 3 | base snapshot |
| HUB-IT-oc-integration | feat/oc-opencode-desktop-integration | 3 | source line of #116: packaging fixes already carried into RC |
| HUB-IT-86 | main | 0 | clean |
| HUB-IT-oc-docs(-v2), oc-ui, oc-web-tools, oc1-isolation, oc3-mcp, oc4-docmcp, vision | respective feat branches | 0 | clean; committed content fully integrated in RC (ancestry-verified) |
| HUB-IT-a9-base-wt | (detached) | 1 | trivial |
| HUB-IT-program-docs | docs/ai-assistant-a11-a24-roadmap | 1 | trivial |

Non-git supporting directories (no source risk): artifacts, dotnet-sdk, pg16,
tools, staging, opencode-artifacts, opencode-upstream (reference clone),
mcp-csharp-sdk (reference), ocr-research-artifacts, portal_dump,
HUB-IT-runtime-* (packaging scratch), Image_scan* (shared JSON data +
backups), altestdb, HUB-IT-recover.git (recovery mirror).

## Canonical catalog decision

`C:\Project\HUB-IT-main` remains the canonical owner workspace (it is the
original clone, on perf/my-files-v2 with owner-active work). The release-
candidate integration lives in `C:\Project\HUB-IT-assistant-rc` on branch
`integration/hub-assistant-release-candidate` (pushed to origin as Draft PR
#130). After the Final Release Gate passes and the merge to main completes,
the canonical workspace returns to HUB-IT-main alone; all oc*/vision/ocr-int
worktrees become deletable AFTER (a) merge confirmation and (b) owner review
of the dirty-file lists above. Until then: nothing is deleted.

## Restoration guarantee

Every integrated line is either (a) merged into the RC branch whose ancestry
was verified against each source PR/branch, or (b) still present as commits on
its own branch in these worktrees and on origin. The RC branch itself is
pushed. Even worktrees with dirty files retain full git history; no unique
committed work exists only in a dirty working tree by construction of git.

# HUB Assistant integration status

**Final Release Gate: NOT PASSED. Do not merge or deploy.**

Task: user-authorized integration of the OpenCode-first HUB Assistant on
`integration/hub-assistant-release-candidate`. The release candidate starts at
`origin/main` `4ec72fba3f79b7845543c21f38684c55deeca9dd`. Work is isolated from
all existing source checkouts and deployment trees. Scope: Assistant Gateway,
corporate MCP, OpenCode Desktop/Broker, documents, web tools, OCR, Vision and
their migrations, verification and packaging. Production restart, deploy,
migration, configuration change, and changes to the frozen native chat are
out of scope.

## Source and ancestry

GitHub refs checked on 2026-12-05. These are source checkpoints, not test
results for the combined tree.

| Source | Source head | Integration state |
| --- | --- | --- |
| `main` | `4ec72fba3f79b7845543c21f38684c55deeca9dd` | First-parent baseline |
| #116 Desktop/OpenCode | `870d845a9a91930fcb0b0cdd3c9b2ffc09fd03b0` | `a0fa2f64a` |
| #125 Server MCP | `ad43719c65e236bb5c9111d072c5cfc234a83894` | `e2bfc6fbd` |
| #126 Document Tools | `bd221b013455127404125bf321b47766c5eb28d4` | `f7f201541` |
| #127 Web Tools (draft) | `6c836ea26f2380082b1b7e2f92590ed8c507f325` | `00cf02d51` |
| #115 OCR Research | `7dbf6e3d3a25b18bfb9000a7c52f7c1f3b02968a` | Contained by #118; no separate merge |
| #118 Native OCR Integration | `7dad67873284d9be93e00929b775bc80937f74d9` | `fe39ba60a` |
| #129 Native Vision (draft) | `b7d26e37a437576fc55159ef6c6ef4b2b7838b0b` | `8684b5e1c` |
| #107 OpenCode program roadmap (draft) | `406644ffd13a9daec65c13f0bb624babca82fc01` | Related documentation; pending review |
| #112 OC2 prototype (closed, unmerged) | `8c342236decfb53b8603ba4a9f7e851b72ee1ce6` | Historical donor; compare unique changes |

`3e9c38750` is the common base of the current `main` and #116.
#125 contains the Desktop line through `27bf8cf56`, not the #116 tip.
#126 contains current `main` and the Desktop line through `796b2ecfa`.
#127, #115 and #129 each contain the current #116 tip. #118 contains #115.
The OC1 tip `d67142ac8` is in #116. #74/#105 are separate A11 release work,
#106 is chat-engine research, and #108 is the independent voice migration
track; none is included merely because it is open.

## Recovery and decisions

- Frozen local recovery namespace: `refs/recovery/hub-assistant-20261205/`
  (18 refs). Includes the existing full document publication stash `79109cc7c`,
  prior UI/document/research tips, and the unrelated dirty root's original HEAD.
- ACL-restricted local snapshots record original tracked diffs, worktree
  status, and five identified untracked GUI/runtime sources. Source checkouts,
  profiles, configurations, data, build evidence and running processes remain
  in place. Private locations and raw artifacts are not GitHub content.
- #116 retains the `main` compile-time guard for WebView2 CDP: only `PerfBench`
  with explicit opt-in may pass the debug port. Production `Release` does not.
- #125 brings in server-side ACL/identity hardening; the four legacy DLP
  collector implementation files stay unchanged and excluded from supported
  runtime/packaging.
- App/chat migrations fork from `20261127_0185`: `main` ends at
  `20261202_0187`, #125 at `20261128_0187`, #127 at `20261204_0188`. Reserve
  `20261205_0189` in the integration queue for a merge-only revision with
  these three parents. Do not rewrite the incoming migration IDs or `main`
  history. Confirm the actual production revision separately before claiming
  previous-release upgrade coverage.

## Acceptance

Existing evidence is evidence for the named source SHA only. The combined
candidate has no release gate evidence yet. In particular, session restore
and document card persistence, grant/session cancellation across MCP and LLM,
runtime artifact regeneration, an isolated PostgreSQL rehearsal, full
MCP/Office/OCR/Vision/web acceptance, Windows installer lifecycle, performance
checks, and independent review of the final HEAD remain unverified.

# ONLYOFFICE reliability program — release gate document

Status 2026-12-09: implementation complete, independently reviewed, verified on the
isolated stand. **Nothing is deployed to production.** Merge and rollout require
separate owner approval. Read this before merging anything.

## Branch structure (local, not pushed)

| Branch | Contents | Tests |
|---|---|---|
| `oo/monitoring-infra` | cache janitor v2 + installer, DS monitor probe + installer, portal ingest/status service + endpoints, expire config, patched quadlet, operations runbook, monitor tests | 18/18 green in-worktree |
| `oo/save-reliability` | OOXML/ODF structural validation, save pipeline hardening (error:1 semantics, statuses 3/7 audit, fetch integrity), regression tests | 99/99 green in-worktree |
| `oo/protect-ui` | `permissions.protect=false` for spreadsheets — **stacked on `oo/save-reliability`** (merge second or retarget) | 99/99 green in-worktree |

The branches are stacked: `protect-ui` = `save-reliability` + one commit. Recommended
merge order: `oo/monitoring-infra` → `oo/save-reliability` → `oo/protect-ui` (retarget
the third PR to main after the second merges, or merge the chain).

### Critical rebase warning

The working tree (`perf/my-files-v2`) is **1210 commits behind `origin/main`**
(fetch verified 2026-12-09). The branches are built on that old base because it is
the code that was actually tested. Before merging, the commits must be rebased onto
current `origin/main` and the test suites re-run. The conflict surface is moderate:
`main.py` lifespan/router sections, `my_files_office.py` callback handler,
`onlyoffice_service.py` config builder. No upstream changes to these areas were
analyzed here — the rebase is a deliberate review step, not a mechanical one.

## Rollout sequence (production, each step separately approved)

1. **Monitoring first** — deploy `oo/monitoring-infra` portal side, set
   `ONLYOFFICE_MONITOR_TOKEN` (portal `.env`) and probe config (`/etc/onlyoffice/monitor.env`
   on the DS host), install the probe cron (`install_monitor.sh`). Verify: payload
   visible in `/api/v1/onlyoffice-monitor/status`, silence alert fires if the probe
   stops. This step is pure addition — nothing existing changes behavior.
2. **Janitor in dry-run** — `install_janitor.sh` (already cron-dry-run). Review the
   dry-run counters for several days. `save_artifacts_reported` must stay small;
   growth means callback failures — investigate, do not delete.
3. **Save reliability** — deploy `oo/save-reliability` portal side. Behavior change:
   corrupt saves are rejected with `error:1` (Document Server keeps its copy in
   `forgotten/`). This is the incident fix. Verification: edit+save a document,
   confirm normal saves unaffected (the e2e suite covers rejection paths).
4. **Janitor apply** — after the dry-run review, one supervised manual `--apply`
   (initial backlog ~12k conv entries ≈ 22 GB; raise `max_deletions_per_run` for
   the first run, then restore 2000/day), then enable `--apply` in cron.
5. **Expire config + image pin** — container recreation per the operations runbook
   (`prepare4shutdown` first!). Validate effective config and editing afterwards.
6. **protect-ui** — merge whenever convenient; no infra dependency.
7. **Cache volume isolation** — separate infrastructure change with the
   virtualization owner (technique proven on the stand; see runbook).

## Rollback instructions

| Component | Rollback |
|---|---|
| Portal monitoring | remove router include + service files; probe cron deletion on DS host (`/etc/cron.d/oo-monitor`); no data migration involved |
| Janitor | remove the cron entry — it never runs otherwise; nothing it deleted can be restored, but everything it deletes is reproducible by construction |
| Save reliability | revert the portal commit. Rejected saves during its lifetime are safe: their content remains in DS `forgotten/` and can be re-ingested manually |
| Expire config/pin | restore previous `onlyoffice.container` (floating `:latest`, no mount), `daemon-reload + restart` — see runbook |
| protect-ui | revert one commit; existing protected documents were never modified either way |

## Forgotten-file recovery procedure (manual)

When a save is rejected as corrupt, the Document Server moves its copy to
`/srv/onlyoffice/lib/documentserver/App_Data/cache/files/forgotten/`. To recover:
1. identify the file by timestamp/name inside the forgotten entry (`output.xlsx` etc.);
2. validate it locally (the portal validator logic in `ooxml_validation.py` can be
   run standalone);
3. if valid, re-ingest by replacing the portal blob through the normal upload path
   as a new version — never by direct blob manipulation;
4. if invalid, the artifact is converter garbage — the last good portal version is
   already the correct state.

## Verification evidence archive

- 117/117 tests in the main tree; per-branch in-worktree runs green.
- Stand: isolated ENOSPC reproduction, orphan-after-restart janitor validation
  (v2: positive and fail-closed paths), conversion load test, config-load proof.
- UI A/B: `protect:false` hides the Protection tab (screenshots in
  `output/playwright/protect_false.png` vs `protect_default.png`), Data-tab filters
  present and activatable.
- Independent reviews (4 directions) processed; all blocker/high findings fixed,
  medium/low documented in `.codex_tmp/oo_reliability/WORK_STATE.md`.

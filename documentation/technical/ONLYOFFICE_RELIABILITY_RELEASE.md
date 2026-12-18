# ONLYOFFICE reliability program - release gate document

Status 2026-12-10: implementation complete, independently reviewed, verified on the
isolated stand, rebased onto current main, PRs open. **Nothing is deployed to
production.** Rollout requires the per-stage approvals below.

## Branches and PRs (rebased onto `origin/main` = d5e516462)

| PR | Branch | Head SHA | Base | Tests (rebased, in-worktree) |
|---|---|---|---|---|
| #183 | `oo/save-reliability` | `b4f3a3fe3` | main | **109/109** office e2e green |
| #184 | `oo/monitoring-infra` | `05aae7c5a` | main | **29/29** (18 janitor + 11 monitor) green |
| #185 | `oo/protect-ui` | `589023b20` | `oo/save-reliability` (stacked) | **109/109** on stack |

Merge order: **#184 and #183 are independent** (disjoint files except none);
**#185 only after #183** - retarget it to main once #183 merges.
Known pre-existing upstream noise: the route auth sweep flags 4 routes that exist
on main itself (`sso/begin`, `mail/office-source`, assistant `webfetch/*`) - the
spot-checked ones reject anonymous callers with non-401/403 codes inside grant
checks. Not a regression of these PRs; upstream maintenance item.

## Production evidence (read-only inventory, 2026-12-10)

Cache tree `/srv/onlyoffice/lib/.../cache/files/data` on the DS host:

| Class | Count | Bytes | Janitor-eligible |
|---|---|---|---|
| `conv_*` conversions | 13,328 | **25.27 GB (93.5%)** | YES - the only auto-deleted class |
| `<hex>_N` save artifacts | 871 | 1.67 GB (6.2%) | NEVER (may be sole copy of user edits) |
| editor base (40-hex) | 16 | 86 MB | never |
| viewer / unknown / other | 0 | 0 | - |
| `forgotten/` | absent (0 files) | 0 | never by design |

Growth, measured by creation time (oldest file mtime per entry):
- **~7.2 GB/day** created in the last 24h: conv 3,486 entries / 6.8 GB/day,
  save artifacts 246 / 0.44 GB/day. Burst pattern in business hours (up to
  ~1,000 entries/hour), still active at scan time.
- **Cache-hit reuse is ~zero**: entries created >48h ago but re-touched <24h ago: 0.
  atime never diverges from mtime across all 14,215 entries - files are
  write-once, read-essentially-never. The mtime-refresh-on-reconversion mechanism
  (proven on the stand) is a theoretical safety net, not a practical load factor.
- Disk: **48 GB total, 39 GB used, 6.6 GB free (86%)**.

### Operational urgency

At the observed creation rate the free space is exhausted in **under a week even
with the janitor running**, because nothing young enough is deletable yet:
mass younger than the 48h floor is untouchable, and ~14 GB of new mass will
arrive in the next 48h against ~4 GB currently past the floor. The disk is
saved by the transition, not endangered by it, only because conversion entries
age past the floor continuously - but the first supervised cleanup should not
wait for the full 48h crossing (see stage 5). If the burst is a one-time batch
import the pressure relaxes by itself; treat that as unknown.

### 48h floor justification

- Steady-state conversion mass at 48h floor ~= 2 days x 7.2 GB/day = **~14.4 GB**,
  plus slow save-artifact growth. With ~12 GB of non-cache system usage the disk
  settles around 60% - acceptable headroom on a 48 GB volume.
- The floor is policy, not correctness: every `conv_*` entry is reproducible
  regardless of age. Age only orders deletion toward the least-recently-used and
  bounds the worst-case re-conversion cost. With measured reuse at zero even 24h
  would be safe; 48h is the conservative choice that still fits capacity. Do not
  raise it - at 72h+ steady state (~21.6 GB) the headroom thins.
- Deletion capacity must exceed creation: 2,000/run once daily (3.8 GB/day)
  **loses** against 7.2 GB/day creation. The installer therefore ships a 6-hour
  cron (4 x 2,000 = up to ~15 GB/day capacity at current average entry size).

## Janitor v2.2 deletion protocol (final release-gate hardening)

1. candidate scan: `conv_*` only, idle past `min_age_hours` (mtime of newest file),
   output complete (no tmp markers, `output.*` present), process scan succeeded and
   shows no reference (fail-closed if `ps` itself fails);
2. the content signature is a SHA-256 over every regular file's (path, size,
   mtime_ns) - a write to any single file invalidates it, even one that moves no
   aggregate; symlinks, fifos/sockets/devices or cross-device entries (nested
   mounts) anywhere in the tree make it permanently ineligible;
3. **rename-then-delete**: the candidate is atomically renamed into the sibling
   `.janitor-quarantine/` (same filesystem, verified via st_dev). The rename is the
   synchronization point - afterwards no process can newly open the entry at its
   original path, and a conversion starting now creates a fresh, too-young
   directory. This closes the scan-to-delete TOCTOU that no pre-delete re-check
   alone can close (rmtree of a large tree is not atomic);
4. settle delay (`quarantine_settle_sec`, default 30s; one bounded wait per batch)
   then digest re-verification inside quarantine; mutation there leaves the entry
   quarantined for operator review instead of silent deletion;
5. crash recovery: quarantine leftovers from killed runs were fully vetted before
   their rename and are collected first once past the settle delay - quarantine
   mass is bounded across crashes;
6. rate-limited, batch-paused, single-instance (flock), journaled (journal
   writability preflight, /tmp fallback, abort when neither writable), machine
   status file consumed by the monitoring probe (`janitor_missing`/`janitor_stale`
   alerts).

Failure model (unchanged and intended): worst case is a transient re-conversion of
a preview - never user data loss. Scope discipline is unchanged: `_N`, `forgotten`,
editor bases, viewer dirs and unknown classes are never deleted.

## Rollout sequence - per-stage acceptance criteria and rollback

Each stage is separately approved. Do not skip stage ordering: monitoring before
everything, automatic deletion last and only on explicit approval.

### Stage 1 - portal monitoring + DS probe (PR #184 portal side)
Deploy: merge #184, deploy portal, set `ONLYOFFICE_MONITOR_TOKEN` in portal `.env`,
run `install_monitor.sh` on the DS host (probe cron every 10 min).
**Acceptance**: `/api/v1/onlyoffice-monitor/status` shows a fresh payload;
disk-percent metric matches `df` on the host within 1pp; forced probe stop raises
the silence alert within the configured window; alerts reach admins.
**Rollback**: remove probe cron on the DS host; portal side is additive-only
(no existing behavior changes), revert the merge if needed.

### Stage 2 - save reliability (PR #183)
Deploy: merge #183, deploy portal.
**Acceptance**: edit+save a real document end-to-end; version history correct;
no elevated callback error rate in monitoring within 24h; corrupt-save rejection
path verified once with a controlled test file.
**Rollback**: revert the merge. Saves rejected during its lifetime are safe -
content stays in DS `forgotten/`, recoverable per the procedure below.

### Stage 3 - protect-ui (PR #185, after #183)
**Acceptance**: spreadsheet editor shows no Protection tab; Data/filters work;
one smoke test per document type.
**Rollback**: revert; no data was ever modified by this change.

### Stage 4 - janitor dry-run (infra side of #184)
Deploy: `install_janitor.sh` on the DS host - cron runs **dry-run only**.
**Acceptance** (after >=48h of dry-run coverage): daily dry-run counters are
sane - `save_artifacts_reported` stable (growth means callback failures:
investigate, never delete), no `errors`, candidates match the inventory model;
journal entries complete.
**Rollback**: remove the cron entry. Nothing has been deleted at this stage.

### Stage 5 - supervised initial cleanup (separate explicit approval)
Analyze the dry-run journal against live portal document keys. Then one
**supervised** `--apply` run. Given the urgency data above, the first run may use
a shortened floor (e.g. 12-24h) as a deliberate operator decision - the floor is
policy, not correctness - with `max_deletions_per_run` raised for the backlog
(~13k entries expected) and the operator watching IO.
**Acceptance**: freed bytes match the journal; zero delete errors; portal preview
regeneration works on demand afterwards; no user-facing incident.
**Rollback**: none needed for correctly deleted entries (reproducible); any
mis-deleted conversion simply re-converts on next access.

### Stage 6 - recurring automatic cleanup (separate explicit approval)
Only after stage 5 acceptance: enable `--apply` in the 6-hour cron at default
parameters (48h floor, 2,000/run).
**Acceptance** (first week): cache mass steady-state ~15 GB; `janitor_missing`/
`janitor_stale` silent; zero `skipped_unstable` trends (a rising trend means a
live-workload interaction - investigate before continuing).
**Rollback**: revert cron to dry-run - deletion stops, everything else keeps working.

### Stage 7 - expire config + image pin (operations runbook)
`local-production-linux.json` mount + digest-pinned image per
`ONLYOFFICE_CACHE_OPERATIONS.md` (config-load behavior proven on the stand:
invalid JSON is fatal and loud, valid config is healthy). Requires a coordinated
Document Server restart window. Independent of stages 1-6 scheduling except it
shares the restart discipline (`prepare4shutdown` first).

### Stage 8 - portal-side acknowledgement ledger (SEPARATE phase, not this rollout)
`_N` artifacts grow at ~0.44 GB/day forever unless the portal can prove which
ones are fully represented in portal state. Prepare as its own design phase:
a ledger recording, per document key, which save artifacts the portal has
acknowledged ingesting; only ledger-acknowledged artifacts past a safety window
become deletion-eligible. Do not implement inside this rollout.

## Forgotten-file recovery procedure (manual)

When a save is rejected as corrupt, the Document Server moves its copy to
`.../cache/files/forgotten/`. To recover: identify by timestamp/name, validate
locally with the portal validator logic, re-ingest through the normal upload path
as a new version - never by direct blob manipulation. If invalid, the artifact is
converter garbage - the last good portal version is already the correct state.

## Verification evidence archive

- 109/109 office e2e + 29/29 infra tests on branches rebased onto main d5e516462.
- Stand: ENOSPC reproduction, orphan-after-restart validation, conversion load
  test, config-load proof, janitor v2.2 quarantine protocol end-to-end (positive
  path, symlink rejection with target intact, crash-leftover collection).
- UI A/B: `protect:false` hides the Protection tab, Data-tab filters functional.
- Production inventory 2026-12-10 (read-only): composition, growth, atime/reuse
  analysis above.
- Five independent review passes processed; blocker/high findings fixed.

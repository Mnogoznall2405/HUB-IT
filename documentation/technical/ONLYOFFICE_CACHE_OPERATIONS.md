# ONLYOFFICE Document Server — cache operations runbook

Operational procedures for the Document Server at `10.103.0.11` (podman quadlet,
`/etc/containers/systemd/onlyoffice.container`). Written after the 2026-12-09
disk-full incident; read the incident analysis in `.codex_tmp/oo_reliability/stage1_findings.md`
before making changes. Sections marked *(review-corrected)* incorporate the findings
of the independent architecture/performance review of 2026-12-09 — earlier drafts of
this document contained assumptions that review disproved; do not rely on them.

## Why the cache grows without bound (Community Edition)

- The document registry lives **in process memory** — there is no postgres/redis/rabbitmq
  inside the container. After any restart the registry is empty, and every cache entry
  created before the restart becomes an orphan that the built-in garbage collector
  can never see again.
- The stock GC (`expire.files`) deletes only entries still present in the registry,
  and it has no knowledge of one-shot conversion artifacts at all.
- **Measured composition (2026-12-09): 95 % of the cache mass is `conv_*` one-shot
  conversion artifacts** — previews of mail attachments and office files
  (12,416 entries ≈ 22.9 GB of 24 GB). Editor save artifacts (`<key>_N`) were
  827 entries ≈ 1.5 GB. The volume of conversions is organic (~400 distinct
  documents/day); conversion keys are deterministic content hashes, so repeats are
  cache hits. The problem is retention, not generation.

## The janitor (`scripts/onlyoffice/oo_cache_janitor.py`) — v2 safety model

**Deletes only entries that are reproducible by construction.** Age alone never suffices.

| Entry class | Treatment |
|---|---|
| `conv_*` conversion artifacts | **the only class deleted automatically**, and only when: idle past the age floor (48 h default) **and** output complete **and** the process scan succeeded and shows no reference **and** the full directory signature (mtime + bytes + file count) is unchanged at deletion time. Verified empirically on the stand: repeat conversion requests rewrite `origin.*`, so hot entries age-reset on use. Worst-case failure is a transient re-conversion for portal-generated conversions — a property of the HUB integration, not of the `conv_` prefix; conversions of documents outside the portal are out of scope for automatic deletion policy |
| `<hexkey>_N` save artifacts | **never deleted automatically** — counted and reported only |
| `view-*` read-only viewer dirs | never deleted automatically — counted (mass is negligible) |
| editor base dirs (40-hex) | **never deleted automatically** — only reported |
| `forgotten/` files | **never touched** |

### Why `_N` save artifacts must never be auto-deleted *(review-corrected, critical)*

An earlier design treated `_N` as redundant when the base directory exists. The
architecture review disproved this with source-level evidence:

- the base directory holds the document state **as of session open**; user edits live
  in the memory-backed changes store, not in the base dir;
- after a successful final save the changes are **deleted** from that store, so the
  base can never again reproduce them;
- therefore an `_N` artifact whose callback failed, was rejected (corrupt payload),
  or never arrived (restart) can be the **only surviving copy of user edits**.

There is no probe that can disprove this from the DS side. Correct future model:
a portal-side acknowledgement ledger (artifact key → confirmed ingest + hash);
until it exists, `_N` entries are operator-reviewed manually. Their mass is small
(≈50 MB/day) — retention is cheap insurance.

### Why the janitor does not use the command service *(review-corrected)*

`POST /coauthoring/CommandService.ashx` `{"c":"info","key":...}` is **not a passive
probe**: `info` triggers `sendStatusDocument`, which POSTs a status callback into the
portal and can mutate portal session state. Additionally `error:0` does not prove a
live session (it only means a registry row exists) and `error:1` cannot prove that
deletion of user-data-bearing entries is safe. Since conversion-artifact safety does
not depend on session state at all, v2 removes the command service from the design.

Rate-limited (default 2000 deletions/run, batched with pauses), single-instance (flock),
JSON-lines journal at `/srv/onlyoffice/log/janitor.log` — with a verified-writability
preflight: if the primary journal is unwritable (e.g. cache filesystem full), the run
falls back to `/tmp/oo-janitor-fallback.log` and says so; if neither is writable the run
aborts, because unaudited mass deletion is never acceptable. Machine-readable status at
`/srv/onlyoffice/maintenance/janitor-status.json` (consumed by monitoring; a missing
status file raises `janitor_missing`, a stale one `janitor_stale`).
Dry-run accounting is separate from real deletion counters (`would_delete` vs `deleted`).
Config is validated before the lock: nonsensical batch/pause/age values or a cache path
outside the canonical `cache/files/data` shape abort the run before any deletion.
The process scan is defense-in-depth only (x2t takes parameters via XML files, so cache
paths rarely appear in argv); its failure is fail-closed and aborts the run.

### Rollout procedure (first time)

1. **Review a dry-run** on the server: `python3 /srv/onlyoffice/maintenance/oo_cache_janitor.py --config /srv/onlyoffice/maintenance/janitor.json` — inspect the counters.
2. **First manual apply run** (requires change approval): add `--apply`, watch the journal. Expected on first run: tens of GB freed (the accumulated conv mass). The initial backlog is ~12k entries; at 2000/run it clears in about a week of daily runs — for the initial remediation a supervised manual run with a temporarily raised `max_deletions_per_run` is appropriate, then return to the default.
3. **Enable cron** — `scripts/onlyoffice/install_janitor.sh` installs a daily 03:17
   entry in **dry-run** mode. After at least one reviewed manual apply, edit
   `/etc/cron.d/oo-cache-janitor` and add `--apply`.
4. Verify idempotence: a second run right after the first should report near-zero candidates.
5. Track `save_artifacts_reported`/`save_artifacts_bytes` in monitoring: growth means
   callbacks are failing — investigate the portal pipeline, do not delete the artifacts.

## Expire tuning (`local-production-linux.json`) *(review-corrected)*

`scripts/onlyoffice/local-production-linux.json` adjusts the stock GC for the
entries it *can* see (in-registry since last restart):

| Key | Stock | Adopted | Reasoning |
|---|---|---|---|
| `expire.files` | 86400 (24 h) | **86400 (unchanged)** | TTL counts from **last open**, not close/idle: a file opened 09:00 and closed 17:00 becomes eligible almost immediately at 6 h. The measured saving would be ≤1.5 GB (≤6 % of cache mass) while heavy documents (multi-minute conversion) would re-convert every morning. 24 h is the floor; 30–48 h is defensible if UX suffers |
| `expire.filesCron` | hourly | every 15 min | cheap pass; smooths bursts instead of one hourly spike |
| `expire.filesremovedatonce` | 100 | 500 | batch size **per pass**, not a per-hour cap — the pass loops until nothing more is eligible. 500/pass is within disk/threadpool budget on this host |
| `expire.sessionidle` | 1 h | 1 h (unchanged) | idle sessions close with a save — stock behavior is right |
| `expire.sessionabsolute` | 30 d | **30 d (unchanged)** | an absolute timeout is a **forced disconnect without client save-flush** (the client disconnects on the warning; reconnect keeps the original session clock — reopening is manual). It is not a zombie-row cleanup mechanism (it iterates live connections only) and in degraded-converter conditions raises data-loss risk. Do not tighten without a staged trial |

These do **not** fix the orphan problem (registry is memory-only) — the janitor does.

## Applying the config + image pin (container recreation — needs approval)

1. Confirm no urgent editing sessions; pick a low-activity window.
2. Drain: `podman exec onlyoffice documentserver-prepare4shutdown` — active sessions
   are force-saved and closed gracefully. Wait for completion (check `supervisorctl status`).
3. Copy artifacts to the host:
   - `scripts/onlyoffice/local-production-linux.json` → `/srv/onlyoffice/ds-local-production-linux.json` (root:root 0640) — **this exact path**: it is the mount source named in the quadlet
   - `scripts/onlyoffice/onlyoffice.container` → `/etc/containers/systemd/onlyoffice.container`
4. `systemctl daemon-reload && systemctl restart onlyoffice` — recreates the container
   with the pinned digest and the mounted config.
5. Verify: open an office document in the portal, edit, save, confirm the callback
   succeeded (portal audit) and the file opens again. Confirm effective config
   (the bind-mount mechanism was validated empirically on the stand: a malformed
   `local-production-linux.json` crashes `docservice` at startup with the file named
   in the error, a valid one loads cleanly — it is unequivocally in the config chain).

Rollback: restore the previous `onlyoffice.container` (floating `:latest`, no config
mount), `daemon-reload + restart`. The janitor is independent and can stay.

## Image pinning notes

The pin is `docker.io/onlyoffice/documentserver@sha256:bff1a9fd...` — **pull verified
empirically**: the stage-6 stand container was created from this exact digest.
Upgrades: deliberately edit the digest in the quadlet after testing on the stand.

## Cache volume isolation (investigation result)

The stage-6 stand proved the technique: a 2 GB loopback filesystem mounted at the
cache `lib` path contains ENOSPC completely (stand volume at 100 % left the host root
untouched, conversion surfaced a clean error, service recovered after cleanup).
For production, a dedicated volume for `/var/www/onlyoffice/documentserver/App_Data/cache`
is the structural fix that turns "disk full kills the host" into "cache full degrades
previews". Sizing: 10–15 GB covers organic conversion churn with janitor headroom.
This is the recommended follow-up infrastructure change, to be scheduled with the
virtualization owner — it was validated, but not applied, in this program.

## What NOT to do

- Never delete cache entries by age alone.
- Never auto-delete `<key>_N` save artifacts — they can be the only copy of user edits.
- Never touch `forgotten/` automatically — it may hold the only copy of unsaved work.
- Never restart the container without `prepare4shutdown` when users may be editing —
  in CE, unsaved session state is memory-resident and dies with the process.
- Never test destructively on this production host — use the stand
  (`onlyoffice-stand` container, port 8081, isolated loopback volume).

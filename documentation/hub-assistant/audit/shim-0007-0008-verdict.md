# Shim patches 0007/0008 — elimination analysis verdict (evidence-based)

Owner directive: remove 0007 after verifying stock-configuration equivalence; evaluate
replacing 0008 with simple build-time substitution — but do not replace a simple patch with
a more complex build-time mechanism without proven benefit.

## Verified facts (upstream v2.4.5, commit `891bb1ba`, `packages/core/src/models-dev.ts`)

1. `ModelsDev.Options` exposes `url/file/fetch/snapshot` — but they are **library
   construction parameters** of `configured(options)`, not user-facing configuration.
2. The canonical global instance is `export const node = configured()` — constructed with
   **no arguments**; no code path in `packages/opencode/src/` or the config system feeds
   user configuration into it (verified: zero `snapshot` references in
   `packages/opencode/src/config/`, zero consumers passing options).
3. No environment variable hooks exist for these options in the upstream module.

## Verdict

- **0007 (`configured({ snapshot: false, fetch: false })`) — KEEP.** No stock equivalence
  exists: there is no user-facing configuration, env var, or extension point that disables
  the models.dev snapshot or network fetch. The patch is one line — the cheapest possible
  implementation of a security-relevant behavior (`fetch: false` prevents unsolicited
  egress to models.dev from inside the container). It is not an outdated workaround; it is
  part of the egress-control posture with no upstream alternative.
- **0008 (snapshot text replaced with `"{}"`) — KEEP as-is.** The replacement is itself a
  one-line patch (775 bytes). A build-time substitution mechanism would be strictly more
  complex for zero additional benefit — the owner explicitly deprioritized that direction.
  0008 is correct-by-construction given 0007: with `snapshot: false` the bundled multi-MB
  catalog text is never read, so embedding `"{}"` instead is a pure win (smaller bundle,
  less commit pressure at module load).

**Net effect of the elimination analysis: zero patches removed from the shim chain — with
evidence.** The simplification yield lies elsewhere (0009-compaction already eliminated
with #151's rejection; the spool subsystem elimination in #137 variant D removed far more
patch volume than 0007/0008 ever could).

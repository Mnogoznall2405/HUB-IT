# GUI patch chain review — evidence notes (extension of the architecture audit)

Scope: `desktop/opencode-gui/upstream-patches/v2.4.2/` — 16 patches, inventoried here for
the first time (the original audit covered only the shim chain). Owner question: which
patches are outdated workarounds, upstream duplicates, or safe removals.

## Inventory with preliminary classification

| patch | size | evident purpose | preliminary verdict |
|---|---|---|---|
| 0001-use-platform-storage-on-web | 0.7K | treat web-platform GUI as having platform storage | **necessary, verified** — v2.4.5 upstream still gates platform storage behind `platform === "desktop"` (`storage.ts`, verified at `891bb1ba`); the HUB GUI embeds as web inside WebView2 |
| 0002-tolerate-opaque-origin-storage | 2.6K | try/catch around localStorage/cookie access that throws in opaque-origin Chromium | **necessary for opaque-origin embeds, verified upstream gap** — v2.4.5 `language.tsx` still performs `typeof localStorage` outside the try block, which itself throws under opaque origin. Removability depends on whether production embedding can never hit opaque origins (the app is served under a virtual-host `https://` origin — see verification step below) |
| 0003-tolerate-opaque-origin-web-locks | 1.0K | same class, navigator.locks | same as 0002 |
| 0005-use-single-embedded-project | 0.9K | HUB single-project embedding model | architectural, load-bearing |
| 0006-employee-lockdown-ui | 27K | RBAC/lockdown UI enforcement | security boundary — must not weaken (owner constraint) |
| 0007-brand-new-session | 1.8K | branding on new-session UX | cosmetic HUB customization |
| 0008-broker-document-uploads | 3.4K | route uploads through the broker | security boundary (document transfer protection) |
| 0009-chat-first-experience | 16K | UX flow customization | UX; NOTE: shares only the number with the shim chain's removed 0009 — different patch entirely |
| 0010-opaque-origin-markdown-worker | 1.2K | same opaque-origin class, worker context | same as 0002 |
| 0011-user-scoped-client-persistence | 1.4K | per-user persistence scoping | HUB multi-user correctness |
| 0012-hub-document-download-cards | 6.8K | document UX feature | HUB feature |
| 0013-hub-saved-document-actions | 15K | document UX feature | HUB feature |
| 0014-host-web-permission-actions | 2.6K | host permission UX | security-adjacent (web permission prompt) |
| 0014-hub-image-prompt-files | 1.9K | image attach UX | HUB feature; **numbering collision — two patches numbered 0014** — cosmetic but should be renumbered at next rebase to avoid apply-order ambiguity in `series` |
| 0015-hub-composer-readiness | 15K | composer state UX | HUB feature |
| 0016-hub-tab-persistence-flush | 2.7K | persistence flush timing | correctness-adjacent |

## Verified facts

1. Upstream v2.4.5 does **not** subsume 0001: `isDesktop` still requires `platform === "desktop"`.
2. Upstream v2.4.5 does **not** subsume 0002's storage hardening: `typeof localStorage` probe
   remains outside the try block in `readStoredLocale`.
3. The opaque-origin trio (0002/0003/0010) is small defensive hardening. Its removal case
   rests on a runtime fact — whether the WebView2 embedding can ever navigate through an
   opaque origin (redirect chains, `about:blank` interludes, sandboxed frames). That check
   is empirical: evaluate `window.location.origin`/`document.origin` across the navigation
   lifecycle in a live session. Until measured, removal is unjustified; the maintenance
   cost of these patches is near zero (tiny, rarely-touched upstream regions).

## Not yet verified (next pass)

- Patch-by-patch upstream-duplication scan for the UX features (0009/0015/0016 are the
  larger maintenance items; 0006 is security-pinned and out of scope for removal).
- Whether 0001 could be eliminated by declaring the embedding platform as desktop-class
  in upstream's platform detection — potentially **more** complex than the one-line patch,
  which the owner explicitly deprioritized ("не заменяй простой upstream patch более
  сложным механизмом без доказанной пользы").

## Conclusion so far

No GUI-chain patch is an evidenced removal candidate today. The chain is mostly HUB-feature
code (documents UX, lockdown, permissions) rather than workarounds; the workaround subset
(opaque-origin trio) is small, cheap and covers an upstream gap verified present in v2.4.5.
The elimination effort belongs on the shim chain's 0007/0008 per the original audit.

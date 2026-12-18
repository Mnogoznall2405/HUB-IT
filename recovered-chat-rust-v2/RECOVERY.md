# HUB-IT Chat Engine V2: partial source recovery

This is a copy of editor history, not a Git checkout or a release. `chat-rust/` keeps the original Cargo layout. `documentation/technical/chat-rust-v2/BENCHMARKS.md` is a historical snapshot, not a benchmark of the restored tree. `evidence/cleanup-archive/` contains three excerpts from the worktree cleanup archive, not complete source files.

For each original path, the newest available on-disk editor snapshot was copied byte-for-byte. Different files can represent different points in time. `RECOVERY-MANIFEST.json` records their provenance and SHA-256 digests. No source was reconstructed from guesses and no database or service was used.

Known missing pieces include the `chatd-core` manifest and crate root (only `src/config.rs` was recovered), and `chatd-transport`'s `write_metrics` module. Do not treat this as a complete list, or the archived test results as results for this tree.

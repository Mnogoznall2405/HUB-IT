# DeepSeek Reasoning Research

Evidence so far (pipe-shim bundle, offsets verified 2026-12-08):
- shim supports reasoning_effort / reasoning:{effort} / output_config.effort emission shapes (~offset 1336875) — provider-dependent
- shim supports prompt_cache_key / prompt_cache_retention / prompt_cache_options (~offset 1390445)
- stream_options.include_usage emission exists in shim — conditional
- opencode go streams include usage by default incl. reasoning_tokens, cached_tokens and cost field

Status: R-reasoning agent completing the dossier (control surface + chain verification).


## MEASURED FINDINGS — 2026-12-08 (empirical, opencode go chain)

### Stream behavior (measured with direct probes + harness instrumentation)
- reasoning_content IS streamed by opencode go from the first chunk (0.0s in direct probes) —
  no upstream silent period for small prompts. Stream carries keys: role, content, reasoning_content.
- usage IS included in the trailing stream chunk BY DEFAULT (no stream_options needed):
  {"usage":{"prompt_tokens":N,"completion_tokens":N,"total_tokens":N,
  "prompt_tokens_details":{"cached_tokens":N},"completion_tokens_details":{"reasoning_tokens":N},
  "cost":...}} — all program-required dimensions exist incl. cost field and reasoning/cached splits.
- deepseek-v4.1-flash reasoning latency is HIGH on agentic prompts: direct probes of even simple
  questions can run 100+s of streamed reasoning before completion. This is model behavior, not harness.

### The first-request stall pattern (measured in harness episodes)
- First episode request (113KB cold payload): response headers in ~4s, then NO chunks for 30s+ —
  cold prefill on ~29k tokens plus reasoning start. The shim abandons the stream (~30s) and retries;
  the retry streams normally. Cost: doubled prefill, +30-60s latency on cold episodes.
- End-of-stream cancellation: the shim cancels streams after the finish_reason chunk — the trailing
  usage chunk is often never consumed because episode teardown happens first. Consequence: usage
  accounting misses values — handled by honest-coverage accounting (absent = unknown, never zero).

### Measurement-validity caveat for v0go-v2inst baseline
- Episode walls 61-172s typical (vs gemini 20-40s); several episodes hit the 240s harness timeout.
  Timeouts truncate episodes that might otherwise complete — pass rates are CONSERVATIVE lower bounds.
  Wall-time comparison vs gemini runs is invalid (different model + different chain).
- The 240s timeout + cancel-retry pattern compound on multi-turn tasks — biggest measurement artifact.

### Shim bundle capabilities (pipe-shim.js offsets, verified)
- reasoning effort control exists: reasoning_effort / reasoning:{effort} / output_config.effort
  emission shapes ~offset 1336875 — provider-dependent, driven by model/provider registration
- prompt caching params exist: prompt_cache_key / prompt_cache_retention / prompt_cache_options
  ~offset 1390445 — driver conditions under investigation (R-reasoning agent)
- stream_options.include_usage emission exists — conditional, driver under investigation

### Open questions (R-reasoning agent active)
- exact config surface to raise reasoning effort for deepseek via opencode go
- whether gateway strips reasoning/cache fields in passthrough
- whether prompt_cache_key is emitted in our chain (cache economics central to cost control)

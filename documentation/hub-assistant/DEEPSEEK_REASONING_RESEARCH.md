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


## CHAIN CONTROL SURFACE — full audit (2026-12-08, R-reasoning agent, file:line evidence)

### Current truth: nothing is activated
- shim registers provider hub + model hub/auto with NO reasoningEffort/variants/capabilities.reasoning/
  supportsPromptCacheKey/settings.cache — reasoning and cache-control surfaces are dormant by config omission
  (harness/shim_runner.py:196-258 reproduces production shape faithfully).
- shim DOES send stream_options.include_usage=true by default; gateway hardcodes it upstream anyway
  (shared/llm/client.py:584-591). Usage availability is NOT the problem — truncation is.

### Gateway is a strict whitelist — extra=forbid
- shared/llm/openai_gateway.py:118-135: reasoning_effort/reasoning/thinking/output_config/prompt_cache_key/
  prompt_cache_retention/parallel_tool_calls are NOT in schema. Sending them now = whole request 422,
  not silent stripping. Gateway copies only messages/model/temperature/max_tokens/tools/tool_choice into
  normalized — even accepted top_p/penalties/stop are dropped.
- EXCEPTION: assistant reasoning_content IS admitted in history messages (openai_gateway.py:50-68) —
  replay support for DeepSeek thinking+tools already exists. 128k cap per message.
- Model is force-resolved server-side; upstream adds UA hub-opencode-gateway/1.0 + x-opencode-session
  (client.py:596-602) when host is opencode.ai — contract satisfied at gateway level.

### DeepSeek upstream truth (official docs)
- model deepseek-v4.1-flash: 1M context, max output 384k; default 8k non-thinking / 64k thinking /
  128k at effort=max. Thinking ENABLED BY DEFAULT at effort=high.
- effort values: none/low/high/max native; aliases minimal→low, medium/xhigh→high, ultra→max.
  OpenCode canonical list none/minimal/low/medium/high/xhigh/max — use only none/low/high/max for DeepSeek.
- context cache is automatic, no opt-in; matching by persisted prefix units (stricter than naive
  common-prefix). prompt_cache_key is NOT a DeepSeek mechanism — byte-stable prompt prefix is what matters:
  invariant tool schemas+ordering, no changing timestamps early, stable serialization.
- usage rides terminal SSE chunk regardless of include_usage (which only controls null-usage on earlier
  chunks). Nested completeness after OpenCode Go normalization — verified empirically present
  (see MEASURED FINDINGS: prompt_tokens_details.cached_tokens and completion_tokens_details.reasoning_tokens
  both observed in direct probe), refuting the historical stripping concern for this chain.

### Activation path for V6 (max reasoning) — the ONLY correct route
1. shim config: variants [{id,settings:{reasoningEffort}}] on model + capabilities.reasoning.effort
   [low,high,max]; select hub/auto#max. Mechanism confirmed present in upstream openai-chat.ts lowering
   (emission conditional only on truthy resolved reasoningEffort).
2. GATEWAY CHANGE REQUIRED FIRST: add reasoning_effort to OpenAiChatCompletionRequest schema with enum
   validation none|low|high|max, copy into normalized, pass upstream via extra_body. Without it the
   variant activation 422s every request.
3. cache: do NOT pursue prompt_cache_key/TTL for DeepSeek — invest in byte-stable prefix instead.
4. program constraint satisfied: no custom reasoning engine — this is the stock OpenCode surface.

### Open uncertainties
- whether shim-side deepseek auto-detection (pipe-shim.js:281 requireReasoning logic) engages for alias
  hub/auto — reasoning_content replay correctness through the shim needs one live verification.
- C# production broker source unavailable in trees; harness claims byte-identical egress replication —
  residual risk noted, no evidence of transforms.

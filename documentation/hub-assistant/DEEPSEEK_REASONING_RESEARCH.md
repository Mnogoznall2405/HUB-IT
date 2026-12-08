# DeepSeek Reasoning Research

Evidence so far (pipe-shim bundle, offsets verified 2026-12-08):
- shim supports reasoning_effort / reasoning:{effort} / output_config.effort emission shapes (~offset 1336875) — provider-dependent
- shim supports prompt_cache_key / prompt_cache_retention / prompt_cache_options (~offset 1390445)
- stream_options.include_usage emission exists in shim — conditional
- opencode go streams include usage by default incl. reasoning_tokens, cached_tokens and cost field

Status: R-reasoning agent completing the dossier (control surface + chain verification).

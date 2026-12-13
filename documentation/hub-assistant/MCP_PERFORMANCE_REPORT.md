# MCP Performance Report

p50/p95/p99, SQL counts, payload sizes, N+1 detection per server tool.

Status: per-tool latency and SQL profiling pending. The measurement below is for
the model request, not execution of the MCP tools.

## Gateway tool catalog: offline replay

OpenCode 2.4.5 from the local Desktop 0.1.56 candidate, synthetic HUB MCP and
local document tools connected. The gateway received 113 tool definitions.
Replay uses the first user turn of each of 500 Russian scenarios, once each,
with this same catalog. Count only `tools`, serialized as compact UTF-8 JSON
(`ensure_ascii=False`, separators `,` and `:`), not conversation or system text.

| Metric | Before | After |
|---|---:|---:|
| Requests with a narrowed catalog | 44 | 110 |
| Requests retaining the full catalog | 456 | 390 |
| Total bytes of tool definitions | 52,346,252 | 44,981,490 |

The 66 additional matches were work email (8), chat handle (8), equipment
identifiers (30) and printer toner (20). The 14.07% reduction is specific to
this mix of prompts. All tools selected in the 544 recorded attempts remained
available. This was not a new live model evaluation or a latency or token estimate.

Four scripted conversations with the packaged shim checked the MCP result
and retained `question` after a tool call. A second user turn restored the
full original catalog. For indirect references such as «какой отдел у автора
письма?» or an uncertain name the gateway must leave the catalog alone.
Run `pytest -q tests/test_assistant_gateway.py -k focuses_only_standalone` in
the isolated test environment to check the routing boundary.

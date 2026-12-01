# Hub.AgentTools

`Hub.AgentTools` is a constrained local MCP document worker for the HUB-IT Desktop/OpenCode integration prototype. It is not a general file manager, shell, agent runtime, OCR service or server-side HUB-IT API.

## Launch contract

```text
Hub.AgentTools.exe --workspace <broker-created-directory>
```

`HUB_AGENT_WORKSPACE` is an alternative configuration source for process supervisors that cannot pass arguments. The process exits with code `2` when the workspace is absent or invalid. MCP uses stdin/stdout; logs and startup errors go only to stderr.

## Security boundary

The broker, not the language model, chooses the workspace. Inputs must be copied into that workspace before the worker starts. The model sees and returns workspace-relative names only.

Current input rules:

- only DOCX and XLSX; PDF input is disabled in this slice because the available PdfPig integration cannot yet enforce semantic parser budgets before open-time materialization;
- relative paths only; absolute paths, UNC paths, traversal, empty/dot segments, ADS syntax, wildcards, control characters, trailing spaces/dots and Windows device names are rejected;
- existing directory or leaf reparse points are rejected;
- default per-file limit is 64 MiB;
- Open XML packages are rejected when they use negative ZIP metadata or exceed entry-count, actually decompressed-size, or XML node/depth/attribute/text/comment/processing-instruction complexity budgets;
- XLSX extraction returns invariant raw/cached cell values rather than evaluating formulas or materializing custom number formats;
- MCP stdin frames are limited to 1 MiB before JSON deserialization, with aggregate limits of 64 MiB and 1024 frames per session; `tools/call` execution is serialized so queued requests cannot run document parsers concurrently; stdout remains protocol-only.

Generated artifacts:

- only DOCX/XLSX in this slice;
- only new files below `output/`;
- existing files are never overwritten;
- writes are serialized and checked against file-count and workspace-byte quotas;
- XLSX input values are literal strings unless a column is explicitly marked numeric; formulas are never generated.

## Important residual requirements

This project is not a sandbox. It must run inside the broker-controlled Windows process isolation described in the OpenCode integration program. In particular:

- the workspace must be private to one job and must not be writable by unrelated processes while the worker runs;
- the broker must copy inputs in and scan/copy outputs out;
- process memory/CPU/time limits remain required because synchronous parser work cannot be fully precommitted or cancelled in the middle of every library call;
- the worker opens a cross-process ownership lock in the workspace and rejects a second concurrent owner. This reduces multi-process quota bypass, but OS quotas and broker singleton launch remain required because the lock is not a defense against external writers;
- network, shell and child-process access must be denied outside this worker;
- PDF parsing is disabled before workspace resolution in this slice. The pinned PdfPig prerelease addressed the stable-release CVE, but independent review showed that byte/stream budgets cannot bound open-time page-tree parsing, xref/object-stream decoding, or high-density operator/graphics-state amplification before materialization. PDF support must remain disabled until a bounded parser integration is designed and proved with adversarial tests.

The implementation reduces TOCTOU risk by hashing and parsing the same in-memory bytes, but pure path-based .NET APIs cannot make a mutable shared workspace race-proof. Immutable broker staging and OS-level isolation remain mandatory.


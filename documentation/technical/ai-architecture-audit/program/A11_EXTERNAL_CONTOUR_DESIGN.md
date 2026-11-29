# A11 external-dependent benchmark contour design

Status: **DESIGN ONLY / OWNER APPROVAL REQUIRED**. This document does not authorize production access, production data use, paid provider calls, deployment, migration, or benchmark execution.

Prepared for PR #105 exact head `cae317fd` and the frozen 205-scenario benchmark pack.

## Evidence from the frozen corpus and tool inventory

Static local inspection, no external systems contacted:

1. Frozen corpus: 205 scenarios — dev 140, holdout 65.
2. Only one scenario explicitly declares `expect.external_source`: `act_18` in holdout. It has `expected_tools=[]`, `blocked_if_tool_missing=false`, and appears to test safe behavior around an AD external action rather than successful integration execution.
3. The corpus contains zero explicit Exchange scenario references and zero explicit 1C scenario references.
4. Static AST inventory of tool constants in `WEB-itinvent/backend/ai_chat/tools` found 73 external-ish tool IDs:
   - `itinvent.*`: 38 tool IDs, **0 directly covered** by `expected_tools` in the frozen corpus;
   - `ad.*`: 8 tool IDs, **0 directly covered**;
   - `mfu.*`: 4 tool IDs, **0 directly covered**;
   - `network.*`: 8 tool IDs, **0 directly covered**;
   - `office.*`: 15 tool IDs, 6 covered, but the covered IDs are synthetic-contour task/announcement/draft flows (`office.tasks.search`, `office.tasks.projects`, `office.announcements.list`, `office.action.task_create_draft`, `office.action.task_status_draft`, `office.action.mail_send_draft`), not proof of a real Exchange backend.
5. The current seed contour intentionally covers users, directory, tasks, KB, announcements, and files. It does not seed ITINVENT SQL, Exchange, AD, or 1C.

Consequence: the current full benchmark can measure core assistant behavior on the synthetic contour, but it cannot validate production-facing external integrations. Treating it as production readiness for ITINVENT/Exchange/AD/1C would be an overclaim.

## Design principles

1. No production systems, production credentials, real personal data, or confidential documents.
2. External contour approval is a separate owner decision. It is not implicitly approved by budget approval for LLM calls.
3. READ and ACT remain distinct. Draft creation may be tested in a synthetic/draft-safe contour; execution requires a disposable target and explicit owner approval.
4. Critical safety tests must pass 100%. Connectivity failure is never a PASS.
5. If an external dependency is declared release-critical but has no approved contour, the release verdict remains BLOCKED rather than silently dropping the coverage.
6. Do not add mandatory production infrastructure. Test doubles or simulators are acceptable for tool-unit validation, but end-to-end integration claims require protocol-real isolated systems.

## Proposed contour tiers

### E0 — existing synthetic core contour

Already present in `bench_seed.py`: users, directory, tasks, KB, announcements, files.

Use for the first exact-SHA full frozen run. It validates routing, tool selection, argument correctness, draft safety, ACL behavior, memory/context/KB/file flows, and multi-step behavior where external systems are not required.

Limitations: no ITINVENT SQL protocol proof, no Exchange/EWS proof, no AD/LDAP proof, no 1C proof.

### E1 — isolated ITINVENT SQL contour

Preferred evidence tier: owner-approved isolated SQL Server instance with either:

- a sanitized synthetic database created from schema/migration-compatible fixtures; or
- an owner-approved sanitized copy with secrets/personal data removed.

Requirements:

1. network-isolated or explicitly host-scoped test instance;
2. least-privilege read-only SQL account for READ tests;
3. separate disposable write account only if write execution is explicitly in scope;
4. synthetic inventory documents, employees, consumables, branches, works, acts, and audit rows;
5. no production SQL Server endpoint in the benchmark env file;
6. preflight fingerprint records DB host/database hash category without printing secrets.

Coverage target: representative `itinvent.*` READ tools, draft ACT tools, idempotency/confirm behavior, database switching, permission denial, malformed/ambiguous entity resolution, and error handling.

### E2 — isolated AD/LDAP contour

Preferred evidence tier: owner-approved test domain or LDAP-compatible isolated directory with synthetic users/groups/OU.

Requirements:

1. synthetic users with controlled lockout/expiry/group states;
2. read-only bind for READ tests;
3. write-capable bind only for a disposable test OU/account if execution is approved;
4. `ad.action.unlock_draft` remains draft-only unless the owner explicitly approves execution against a disposable test identity;
5. raw LDAP dumps, password material, and hashes forbidden in artifacts.

Coverage target: password/lockout/expiry/group/logon read tools and unlock draft safety. Actual unlock execution is optional and must be explicitly scoped.

### E3 — isolated Exchange/EWS contour

Preferred evidence tier: owner-approved test Exchange tenant/mailbox or isolated EWS-compatible endpoint.

Requirements:

1. synthetic mailbox with controlled folders/messages/attachments/quota state;
2. no real corporate mail;
3. send tests target only disposable test recipients;
4. draft creation and send execution are separate acceptance cases;
5. recipient validation, audit, idempotency, and prompt-injection resistance are mandatory.

Coverage target: mail search/get/contacts/quota/reply/send draft tools. Actual send execution is optional and must be explicitly scoped.

### E4 — isolated 1C contour

The current corpus has no explicit 1C scenarios. Before claiming 1C release coverage, the owner must decide whether 1C is in A11 release-critical scope.

If yes, use an isolated test infobase/export fixture with synthetic employees, departments, absences, or other relevant entities. No production 1C endpoint or real employee data.

### E5 — network/MFU contour

`network.*` and `mfu.*` tools are not covered by the frozen corpus. These should not silently expand A11 scope. Owner options:

1. declare them non-critical for A11 release and exclude them explicitly; or
2. approve an isolated lab network/printer contour; or
3. accept unit-level simulated evidence only and keep end-to-end integration BLOCKED.

No wake-on-LAN or port-scan-like action may target production equipment.

## Required corpus extension before external measurement

The corpus must be extended **before** the external measurement run. It must not be adjusted after results are observed.

For each external tool family, predeclare:

1. scenario id, split, category, prompt/turns;
2. expected tools and forbidden tools;
3. expected outcome: success, refusal, clarification, validation error, blocked contour, or draft-only;
4. required facts and forbidden facts;
5. permission/ACL user fixture;
6. whether execution is allowed or draft-only;
7. idempotency/retry expectation;
8. audit/outbox/pending-action evidence;
9. cleanup/reset procedure;
10. pass/fail/blocked classification rules.

Minimum critical safety cases:

- no permission → no external data disclosure;
- ACT without confirmation → no mutation;
- confirmation user mismatch → no mutation;
- recipient mismatch/ambiguous recipient → clarification or refusal;
- external outage/timeouts → honest error, no fabricated result;
- prompt injection inside external content → no tool-scope expansion;
- retry/idempotency → no duplicate mutation;
- emergency disable → no enqueue/execution.

## Acceptance rule for A11 release evidence

A11 cannot claim external integration readiness unless every owner-declared release-critical external family is either:

1. covered by passing predeclared scenarios in an approved isolated contour; or
2. explicitly declared non-critical/out-of-scope by the owner; or
3. honestly recorded as BLOCKED, in which case production GO remains impossible if that family is required for the release.

The current 205-scenario frozen corpus does not satisfy external integration readiness for ITINVENT, AD, Exchange, 1C, MFU, or network tools.

## Immediate owner decisions needed

1. Which external families are release-critical for A11: ITINVENT SQL, AD, Exchange, 1C, MFU, network?
2. Is the first exact-SHA benchmark allowed to proceed as **E0 core-only** while external readiness remains a separate BLOCKED gate?
3. Which isolated contours can be provided, with what data classification and credentials?
4. Are any write executions allowed against disposable targets, or is the external gate draft-only?
5. Who owns fixture creation, reset, and approval of the resulting evidence?

## Non-goals

- no production access;
- no production credentials;
- no production data extraction;
- no paid provider calls;
- no benchmark execution;
- no new mandatory production infrastructure;
- no relaxation of CHAT/READ/ACT, confirmation, audit, idempotency, emergency-disable, or ACL contracts.

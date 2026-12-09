# MCP Tool Quality Matrix

Authoritative static inventory of the 100 server-side python-registered MCP tools — verified
identical to fixture catalog prod_mcp_tools.json (100/100, same order). Research date 2026-12-08,
evidence base: static source analysis with file:line references. Local document tools
(Hub.AgentTools.exe) and built-in OpenCode tools are separate catalogs — pending their sections.

## Global model

- RBAC central enforcement: backend/ai_chat/tools/registry.py:148-160 — admin_only then
  user_can_use_tool(); permission map ai_chat/tool_permissions.py. NO tool lacks the central check.
- Timeouts: wall-clock 120s default (AI_TOOL_WALL_TIMEOUT_SEC), SQL Server statement 60s for AI
  reads; action-confirm SQL 120s, HTTP confirm 130s; mail EWS 180s; workday summary 300s;
  ai.files.* 300-600s; 1C outer 75s/inner ~45s; LDAP connect 10s/receive 30s.
- Error shapes: 4 non-uniform families (controlled diagnostic, validation invalid_arguments,
  tool-local ok:false, orchestrator-truncated exceptions) — uniformity gap documented.
- Side-effect classes: 75 read, 18 action/draft, 4 artifact/file, 2 delivery, 1 meta.
  No direct domain writes — mutations are draft action cards confirmed separately, though the
  draft itself writes AppAiPendingAction.

## Domain distribution (100)

| domain | count | tools |
|---|---|---|
| IT Invent equipment/core | 29 | equipment_search(+universal/multi_db/get_card/list_by_branch/export/history/acts/models_search), consumables_search, directory x6 (branches/types/locations/statuses/vendors/departments), analytics_summary, entity_resolve, acts_pending, 8 action drafts |
| employees/persons/address | 7 | employee_search, employee_list_equipment, user_by_name, user_full_context, directory_people_search, directory_department_get, audit_dismissed_with_equipment |
| Active Directory | 8 | password_status(user/mailbox), expiring_soon x2, lockout_status, unlock_draft, user_groups, logon_history |
| mail | 6 | mail_search, get_message, contacts_resolve, send/reply drafts, quota_report |
| tasks/projects | 6 | tasks_search/get/projects, create/comment/status drafts |
| office misc | 3 | workday_summary, announcements list/get |
| knowledge base | 5 | articles_search/get, attachments get_text/send, categories_list |
| voice/protocols | 2 | meetings_search, meeting_get |
| inventory/MFU/network | 16 | computers search/get/changes/software_search, mfu list/status/pages/low_toner, network socket/branch/ports/ping/dns/ssl/host_info/wol_draft |
| warehouse/1C | 3 | balances_search, it_requests search/get |
| self-service/personal | 8 | me.equipment/computer_health/account_status/mailbox_quota/files_search/files_attach/it_requests, helpdesk_request_draft |
| generated files | 3 | ai.files.create/report/convert_document |
| chat/meta | 4 | chat.users_search, conversations_search, message_send_draft, ai.request_tool_group |

Per-tool details (params/RBAC/timeout/errors) — see audit snapshot in
documentation/hub-assistant/audit/mcp-inventory-2026-12-08.md (full tables).

## CONFIRMED DEFECTS (evidence-ranked)

### D1 — two action tools broken end-to-end (CRITICAL)
status_change_draft (itinvent.py:2092) and location_change_draft (itinvent.py:2144) create
pending actions whose action_type has NO handler in the confirmation dispatcher
(action_cards.py:2337-2391) — the card is created but confirmation fails as unknown action.
Plus LocationChangeDraftArgs requires only inv_nos (itinvent.py:1855-1862) — drafts without
any target branch/location are possible. Reproduction path known; fix = dispatcher branches
+ schema tightening. BENCHMARK-CONFIRMABLE.

### D2 — RBAC composite leak in user_full_context (SECURITY)
Central permission is only database.read, but the composite returns AD fields and computer
sessions (itinvent.py:2550-2554) — users without ad.users.read/computers.read receive those
data. No per-section permission gating unlike employee_list_equipment.compare_1c which does
check (itinvent.py:1189-1191). Program constraint: security must not weaken — this is a
strengthening fix candidate.

### D3 — network.host.ping description references nonexistent tools
itinvent.user.computer / itinvent.equipment.online_status are not registered (network.py:310-313,
only legacy permission-map entries) — actively misleads the model into failed calls.

### D4 — person-search sibling overload (benchmark-measured)
employee_search vs user_by_name are true duplicates (same queries.search_employees backend,
itinvent.py:1108 vs 2192). Canonicality model per V2_DESIGN confirmed production-true.

### D5 — schema/runtime requirement mismatches (systemic)
~10 tools declare params optional that runtime requires: works drafts identifier
(itinvent_works.py:44-60), consumable drafts (action_cards.py:1224-1235), task create
assignee/controller/project (office.py:682-687), chat recipient (action_cards.py:1680-1681),
mfu inv_no/ip (mfu.py:259-260,340-341), network branch ids (network.py:130-137,170-177,202-209),
directory query-or-department (directory.py:107-108). Model hits validation errors post-call
instead of schema prevention — wasted round-trips, exactly the cost driver benchmark measures.

### D6 — policy inconsistencies (document, deliberate-review)
me.* tools need only chat.ai.use yet read domain data about self (acceptable self-service
policy — must be explicit); helpdesk flow env-dependent mail.access surprise; workday_summary
exact-permission oddity; kb.attachments.send is delivery side-effect with only kb.read.

### D7 — error shape non-uniformity — 4 families, model cannot reliably distinguish
validation/transient/permission/not-found/internal.

### D8 — overlapping artifact creation paths: ai.files.create vs ai.files.report vs
itinvent.equipment.export — descriptions partially disciplined, residual overlap cases.

### D9 — language/style inconsistency: english descriptions with russian examples, mixed
runtime error languages, response-policy embedded in AD tool descriptions (ad.py:82-84).

# V2 experiment design — tool metadata rewrite (production-true, evidence-grounded)

Status: DRAFT pending V0 baseline + V1 result. Delivery channel: MCP server metadata only
(zero runtime change — pure HUB-side per synthesis). Measurement: dev set k=5 vs V0/V1
with compare.py; adoption gate = cost-per-solved reduction without pass-rate regression.

## Evidence basis (all in ledger)

1. V0 pathology: 6-12 tool calls for single person lookups; every sibling called, most twice.
2. Production descriptions carry zero discrimination signal; employee_search doesn't even
   document its returns; user_by_name is a functional duplicate of employee_search.
3. R3: descriptions are a proven causal control surface (up to 10x usage shift).
4. M5: double-prefix naming costs ~1k tokens/request of pure noise.

## Production-true source canonicity (verified in backend implementations)

| question type | canonical source | tool |
|---|---|---|
| position, department, office, work contacts, absence | 1C ZUP (HR system of record, privacy-curated) | directory_people_search |
| equipment ownership resolution (OWNER_NO), equipment_count | ITinvent | itinvent_employee_search |
| computer sessions, IP, online status, AD + equipment composite | ITinvent+AD composite (heavy) | itinvent_user_full_context |
| password expiry | AD | ad_user_password_status |
| chat mentions/ids | Hub chat | chat_users_search |
| user_by_name | DUPLICATE of employee_search — legacy alias | (deprecate or redirect) |

## V2 intervention content (draft rewrite, Russian — matching existing catalog language)

Principles per R3: decision rules in descriptions ("use for X; NOT for Y — use Z instead"),
document return shapes, negative constraints where confusion is measured, sibling cross-links.
Scope discipline: person-search family FIRST (top confusion), then measure; catalog-wide
rewrite is a follow-up experiment, not part of V2.

Draft examples (final wording after baseline analysis):

- directory_people_search: "Кадровый справочник компании (1C ЗУП). Используй для должности,
  отдела, кабинета, рабочих телефонов/email и отсутствия (отпуск/больничный). Это canonical
  источник кадровых данных — не вызывай itinvent_employee_search или user_by_name для этих
  вопросов. Не содержит данных об оборудовании — для техники сотрудника используй
  itinvent_employee_list_equipment."
- itinvent_employee_search: "Поиск сотрудника в ITinvent для разрешения OWNER_NO —
  необходим перед запросами об оборудовании. Возвращает owner_no, ФИО, отдел, филиал,
  должность, количество техники. Для должности/контактов как таковых canonical источник —
  directory_people_search; не дублируй оба."
- ad_user_password_status: "ТОЛЬКО срок действия пароля учётной записи AD. Не использовать
  для любых других вопросов о сотрудниках."

## Measurement protocol

1. Fixture must serve rewritten metadata: prod_mcp_tools.json is the production render —
   V2 variant = same file with rewritten descriptions for the target family (variant file,
   not editing the canonical artifact).
2. Harness support needed: fixture catalog-path override per run (implement when V1 finishes).
3. Metrics: primary = cost-per-solved + mean tool calls on person-family tasks;
   guardrail = overall pass@1 no regression; McNemar for pass differences.
4. Noise discipline: tool-count reduction is the expected large-effect signal; pass-rate
   differences at this n are mostly undecidable — report as such.

## Open dependency

Double-prefix fix (M5) is a SEPARATE micro-experiment candidate (V2b): renaming tools
server-side to drop redundant prefix. Evaluate after V2a — one change at a time.

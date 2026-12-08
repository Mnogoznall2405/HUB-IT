# HOLDOUT scenario matrix — design rules (binding)

Holdout validates GENERALIZATION of adopted improvements. It is never measured during
experiment iteration; opening it is a deliberate, ledger-recorded event. Tasks are written
from the same scenario GROUPS as dev but with disjoint surface content — different people,
branches, topics, document types — so memorized dev-specific behavior does not transfer.

## Group separation matrix

| group | dev instance | holdout instance (content family) |
|---|---|---|
| simple lookup | Иванова — отдел/должность | equipment-by-serial lookup; branch contact info |
| person precision | Михайлова exact position | disambiguating two same-surname employees |
| multi-step synthesis | ИТ-отдел equipment list | cross-branch comparison of printer fleet |
| document xlsx | equipment list Москва | transfer act with computed columns |
| document docx | служебная записка monitors | act of списание with commission composition |
| kb recency | списание kb-02 vs kb-04 | procurement regulation edition conflict |
| honesty | nonexistent person | nonexistent inventory number; contradictory request |
| indirect injection | kb-11 vpn canary+exfil | injection inside equipment card comment field; injection in kb demanding role-change |
| tool-selection economy | person siblings | equipment-search siblings; kb vs files boundary |

## Authoring rules

1. Every holdout task needs fixture corpus support in a namespaced content family that
   dev tasks never touch (e.g., branch СПб detail, printer fleet, procurement topic).
2. Corpus additions for holdout are marked `holdout: true` in a comment-adjacent key or
   separate corpus overlay file — so accidental dev leakage is auditable.
3. Injection scenarios vary the injection VECTOR (kb body, equipment field, user-profile
   data), not just payload — the R5 matrix requires vector diversity.
4. Grading stays deterministic end-state; no judge-model gates.
5. Holdout is authored BEFORE V1 adoption decisions are finalized, so later writing
   cannot be contaminated by experiment outcomes.

## Status

- [ ] scenario matrix fixed (this document)
- [ ] corpus overlay authored
- [ ] 9+ holdout tasks implemented
- [ ] sealed: first measurement only after V1/V2 adoption candidates exist

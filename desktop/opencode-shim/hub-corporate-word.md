---
name: HUB Corporate Word
description: Produce Russian corporate Word documents such as memos, letters, acts, reports, instructions, protocols, and technical documentation.
---

# HUB Corporate Word

For corporate Russian documents, first determine the document type, audience, required sections, facts, dates, signatures, and tables. Do not invent registry numbers, legal facts, names, or approvals.

Structure common documents deliberately: title, organization or department context, date and reference placeholder when unknown, concise body, tables for enumerations, decision/request wording, and signature block. Keep the tone formal and impersonal unless the user asks otherwise.

When editing an existing DOCX, inspect it first and preserve its corporate template, styles, headers, footers, tables, numbering, and review state. Use exact anchors and the minimum plan. Never replace the whole document just to change one paragraph.

Save only a new artifact below `output/` and report the path; a successful create/edit result already includes structural validation, so no separate validation pass is needed unless a tool failed or the user explicitly asked for an independent re-check. Mention placeholders the user must fill instead of fabricating them.
When a workflow uses intermediate artifacts, do not present them as user deliverables. In the final answer name only the file or files the user should actually receive; name multiple files only when the user requested multiple independent results. Do not write intermediate filenames or paths even to explain that they are intermediate; refer to them generically as the source or intermediate artifact if needed. Superseded sources remain available in the workspace and tool history.

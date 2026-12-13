---
name: HUB Template Filling
description: Discover and fill DOCX, XLSX, and PPTX templates while preserving formatting, formulas, headers, footers, images, and unbound content.
---

# HUB Template Filling

Always call `inspect_template` before `fill_template`. Use only confirmed slots for scalar values. Repeating rows are candidates inferred from `{{Field}}` conventions and are not confirmed merely because the model guessed their meaning; verify table path and row index from inspection.

Never invent names, positions, dates, document numbers, amounts, approvals, or legal facts. If required values are missing, ask the user or leave an explicit placeholder according to the requested missing-value behavior.

Use `fill_template` rather than rewriting the document. It preserves the source template and produces one new artifact below `output/`. Word scalar slots are content controls or bookmarks; PowerPoint scalar slots are unique shape names; repeating Word tables use typed row records. Excel coordinates can be addressed through typed workbook plans when template slots are unavailable.

A successful fill result already carries structural validation; report unresolved placeholders, ambiguous slots, unsupported media/chart cases, and the output path without re-validating or re-reading the new artifact merely to confirm it. Use validate/read tools only after a tool failure or an explicitly requested independent re-check. The original template must remain byte-identical.
When a workflow uses intermediate artifacts, do not present them as user deliverables. In the final answer name only the file or files the user should actually receive; name multiple files only when the user requested multiple independent results. Do not write intermediate filenames or paths even to explain that they are intermediate; refer to them generically as the source or intermediate artifact if needed. Superseded sources remain available in the workspace and tool history.

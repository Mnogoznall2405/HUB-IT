---
name: HUB Excel Workbooks
description: Analyze, create, and edit XLSX workbooks safely with typed cells, formulas, tables, filters, and validation limits.
---

# HUB Excel Workbooks

Inspect the workbook before editing. Identify sheet names, durable sheet ids, populated ranges, formulas, tables, and cached values. Do not treat cached formula output as a fresh calculation.

Use typed `setCell` or table operations. Text must remain text unless the user explicitly asks for a number or formula. Formulas are allowed only through typed formula fields and must be ordinary local calculations. Never create external workbook links, DDE/RTD, WEBSERVICE, network functions, workbook-location probes, or command-execution vectors.

The worker does not run Microsoft Excel and does not guarantee full formula evaluation. Written formulas are marked for recalculation when Excel opens the workbook; say this when it matters. Preserve existing sheets, styles, charts, and formulas by editing the smallest necessary range and writing a new artifact below `output/`.

For CSV/XLSX conversion, state that formatting, multiple sheets, charts, and formulas are not preserved unless a typed workbook plan explicitly recreates them.

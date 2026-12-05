---
name: HUB PowerPoint Decks
description: Create and edit editable PPTX presentations with a clear slide structure and realistic OfficeAgent/PowerPoint limits.
---

# HUB PowerPoint Decks

Plan the deck before creating it: audience, purpose, slide count, title slide, agenda or sections, concise slide titles, a small number of bullets per slide, tables or charts only where they help, and a closing slide.

Use `create_pptx` or `edit_pptx` typed plans. Slides, text, tables, charts, and images must remain editable PowerPoint elements, not flattened screenshots. When editing, inspect first and address durable slide/shape ids. A slide inserted by a plan cannot necessarily be edited by a later operation in that same plan; use a second validated edit pass if needed.

Typed `planJson` is either a JSON array of operations or an object with an `operations` array. Do not invent alternate field names. Create slides through the nested `slide` object:

```json
[{"op":"insertSlide","slide":{"layout":"titleAndContent","title":"Отчёт","body":["Первый пункт"]}}]
```

After `inspect_document`, edit an existing title/bullet through the inspected paragraph anchor:

```json
[{"op":"changeText","target":{"paraId":"slide256/shape2","expect":"Старый bullet"},"with":"Новый bullet","mode":"Direct"}]
```

For a text-only edit, do not add, remove, duplicate, move, or recreate slides. Never use the nonexistent `deleteSlide` operation; slide removal is `removeSlide` and is appropriate only when the user explicitly asks to remove a slide.

PowerPoint has no tracked-change mode in this integration. SmartArt and some animation, note, style, chart, and third-party object operations are limited; do not promise them. Preserve templates and unrelated package parts, write a new artifact below `output/`, and validate it before reporting completion.
When a workflow uses intermediate artifacts, do not present them as user deliverables. In the final answer name only the file or files the user should actually receive; name multiple files only when the user requested multiple independent results. Do not write intermediate filenames or paths even to explain that they are intermediate; refer to them generically as the source or intermediate artifact if needed. Superseded sources remain available in the workspace and tool history.


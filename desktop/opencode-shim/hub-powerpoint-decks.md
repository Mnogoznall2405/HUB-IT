---
name: HUB PowerPoint Decks
description: Create and edit editable PPTX presentations with a clear slide structure and realistic OfficeAgent/PowerPoint limits.
---

# HUB PowerPoint Decks

Plan the deck before creating it: audience, purpose, slide count, title slide, agenda or sections, concise slide titles, a small number of bullets per slide, tables or charts only where they help, and a closing slide.

Use `create_pptx` or `edit_pptx` typed plans. Slides, text, tables, charts, and images must remain editable PowerPoint elements, not flattened screenshots. When editing, inspect first and address durable slide/shape ids. A slide inserted by a plan cannot necessarily be edited by a later operation in that same plan; use a second validated edit pass if needed.

PowerPoint has no tracked-change mode in this integration. SmartArt and some animation, note, style, chart, and third-party object operations are limited; do not promise them. Preserve templates and unrelated package parts, write a new artifact below `output/`, and validate it before reporting completion.

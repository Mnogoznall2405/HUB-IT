

## PDF manipulation libraries — verdict (2026-12-01)

Required ops: create, merge, split, rotate, reorder, compress, forms, watermark, searchable PDF overlay.

- **PDFsharp 6.2.4 — RECOMMENDED primary.** MIT license (permissive!). Fully managed, cross-platform, zero native deps, netstandard2.0/net8 compatible. Does: create, merge, split, rotate, reorder, encrypt, AcroForms, watermark-via-overlay, PDF/A. Does NOT: text extraction (have PdfPig), rendering (have PDFium). NOTE: 6.5.0+ switched to AGPL/commercial — PIN VERSION 6.2.4 exactly, same API.
- **qpdf — optional auxiliary CLI.** Apache 2.0. Best-in-class repair/linearize/structural transforms of damaged PDFs. External process, not a .NET lib — use only if damaged-PDF repair becomes a real requirement.
- **MuPDF/miPDFlib — REJECTED for distribution**: AGPL or commercial. Same problem as PyMuPDF.
- iText/QuestPDF — AGPL or revenue-tiered commercial, unnecessary given PDFsharp coverage.
- Searchable PDF: PDFsharp can draw invisible text (render mode 3) over scanned page images — standard OCR-overlay technique, implementable in ~100 lines.


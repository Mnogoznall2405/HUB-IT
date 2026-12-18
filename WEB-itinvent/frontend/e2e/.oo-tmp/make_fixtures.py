"""Build acceptance fixtures: big multi-sheet XLSX, minimal PPTX, PDF for fallback."""
import os, sys, zipfile

OUT = os.path.dirname(os.path.abspath(__file__))

def big_xlsx(path, sheets=6, rows=9000, cols=18):
    from openpyxl import Workbook
    wb = Workbook()
    for s in range(sheets):
        ws = wb.active if s == 0 else wb.create_sheet(f"Sheet_{s+1}")
        ws.title = f"Sheet_{s+1}"
        for r in range(rows):
            ws.append([f"s{s+1}-r{r}-c{c}-payload-data-{r*cols+c}" for c in range(cols)])
    wb.save(path)
    return os.path.getsize(path)

PPTX_CT = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'''
PPTX_RELS = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'''
PPTX_PRES = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>'''
PPTX_PRES_RELS = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'''
PPTX_SLIDE = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>PPTX ACCEPTANCE MARKER 77 - slide render check</a:t></a:r></a:p><a:p><a:r><a:t>Vtoraya stroka slayda.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'''
PPTX_SLIDE_RELS = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'''

def minimal_pptx(path):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", PPTX_CT)
        z.writestr("_rels/.rels", PPTX_RELS)
        z.writestr("ppt/presentation.xml", PPTX_PRES)
        z.writestr("ppt/_rels/presentation.xml.rels", PPTX_PRES_RELS)
        z.writestr("ppt/slides/slide1.xml", PPTX_SLIDE)
        z.writestr("ppt/slides/_rels/slide1.xml.rels", PPTX_SLIDE_RELS)
    return os.path.getsize(path)

def preview_pdf(path, text):
    import pymupdf
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 100), text, fontsize=14)
    doc.save(path)
    doc.close()
    return os.path.getsize(path)

if __name__ == "__main__":
    print("xlsx:", big_xlsx(os.path.join(OUT, "big-book.xlsx")))
    print("pptx:", minimal_pptx(os.path.join(OUT, "accept.pptx")))
    print("pdf:", preview_pdf(os.path.join(OUT, "marker-preview.pdf"), "ACCEPTANCE MARKER 42 - PDF fallback artifact"))

"""Local synthetic PDF text/slice/oracle checks; no service, real documents or network."""

import argparse
import base64
import hashlib
import io
import json
import os
import runpy
import secrets
import subprocess
import tempfile
import unicodedata
from pathlib import Path

import pymupdf as pdf
from PIL import Image, ImageDraw, ImageFont


def compact(text):
    return "".join(unicodedata.normalize("NFKC", text).split())


def fixtures(root):
    fonts = Path(os.environ["WINDIR"]) / "Fonts"
    arial = str(fonts / "arial.ttf")
    phrase = "Для служебного пользования"
    caption = "Проверка документа"
    doc = pdf.open()
    for i in range(1, 13):
        page = doc.new_page()
        page.insert_text((50, 70), f"Лист {i:02}: сверка", fontname="testfont", fontfile=arial, fontsize=18)
        if i == 1:
            page.insert_text((50, 110), phrase, fontname="testfont", fontsize=18)
        if i == 2:
            # Image only in this area: its text must reach OCR, not the PDF text layer.
            img = Image.new("RGB", (1000, 180), "white")
            ImageDraw.Draw(img).text((25, 35), caption, font=ImageFont.truetype(arial, 70), fill="black")
            with io.BytesIO() as stream:
                img.save(stream, format="PNG")
                page.insert_image(pdf.Rect(50, 90, 550, 180), stream=stream.getvalue())
    mixed = root / "Контрольный документ.pdf"
    doc.save(mixed)
    doc.close()
    mixed_text = "".join(f"Лист {i:02}: сверка" + (phrase if i == 1 else "") for i in range(1, 11))

    doc = pdf.open()
    page = doc.new_page()
    for x, y, word in [(40, 60, "Колонка А"), (40, 90, "Строка Б"),
                       (300, 60, "Колонка В"), (300, 90, "Строка Г")]:
        page.insert_text((x, y), word, fontname="testfont", fontfile=arial)
    columns = root / "columns.pdf"
    doc.save(columns)
    doc.close()

    # Set an explicit supplementary code point in the ToUnicode CMap instead
    # of relying on the fixture writer's non-BMP font encoding.
    doc = pdf.open()
    page = doc.new_page()
    page.insert_text((50, 70), "X", fontname="testfont", fontfile=arial)
    font = page.get_fonts()[0][0]
    cmap = int(doc.xref_get_key(font, "ToUnicode")[1].split()[0])
    glyph = pdf.Font(fontfile=arial).has_glyph(ord("X"))
    doc.update_stream(cmap, f"""/CIDInit /ProcSet findresource begin
12 dict begin begincmap /CMapName /Synthetic def /CMapType 2 def
1 begincodespacerange <0000> <FFFF> endcodespacerange
1 beginbfchar <{glyph:04X}> <D83DDE80> endbfchar
endcmap CMapName currentdict /CMap defineresource pop end end""".encode())
    supplementary = root / "unicode.pdf"
    doc.save(supplementary)
    doc.close()
    return {mixed: (mixed_text, 3), columns: ("Колонка АСтрока БКолонка ВСтрока Г", 1),
            supplementary: ("\U0001f680", 1)}


def worker(cmd, path):
    p = subprocess.run([*cmd, str(path)], cwd=path.parent, capture_output=True, timeout=20, check=True)
    return {k.replace("_", "").lower(): v for k, v in json.loads(p.stdout).items()}


def check_limits(root, commands, rows):
    for kind, width in (("dense", 75), ("max_text", 260), ("locked", 0)):
        path = root / (kind + ".pdf")
        with pdf.open() as doc:
            if width:
                for _ in range(10):
                    doc.new_page(width=1900, height=1400).insert_text(
                        (10, 20), "\n".join(["X" * width] * 100), fontsize=8)
                doc.save(path, deflate=True)
            else:
                doc.new_page().insert_text((20, 20), "Synthetic sample")
                doc.save(path, encryption=pdf.PDF_ENCRYPT_AES_256,
                         user_pw=secrets.token_hex(8), owner_pw=secrets.token_hex(8))
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        for name, cmd in commands.items():
            r = worker(cmd, path)
            units = len(r["text"].encode("utf-16-le")) // 2
            row = {"hash_ok": r["filehash"] == digest, "units": units}
            if kind == "dense":
                row["text_ok"] = compact(r["text"]) == "X" * 75000
                row["slice_ok"] = not r["reason"] and r["pages"] == 3 and bool(r["sliceb64"])
            else:
                row["no_slice"] = r["pages"] == 0 and not r["sliceb64"]
                row["incomplete_ok"] = (r["reason"] == "pdf_text_too_large" if width
                                        else bool(r["reason"]) and not r["text"])
                if width and name == "candidate":
                    row["bound_ok"] = units == 256000
            rows[f"{kind}/{name}"] = row


def ocr(doc, tool, root):
    rows = []
    for n in range(3):
        image = root / "ocr.png"
        doc[n].get_pixmap(dpi=300).save(image)
        run = subprocess.run([str(tool), str(image), "stdout", "-l", "rus+eng", "--psm", "6"],
                             cwd=root, capture_output=True, timeout=30, check=True)
        rows.append(run.stdout.decode("utf-8").strip())
    return rows


def main(args):
    tool = args.tesseract.resolve(strict=True)
    commands = {k: [str(exe.resolve(strict=True))] + ([] if k == "python" else ["--pdf-worker"])
                for k, exe in (("python", args.python_worker), ("control", args.control), ("candidate", args.candidate))}
    rows = {}
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        for path, (expected, pages) in fixtures(root).items():
            with pdf.open(path) as doc:
                oracle = "".join(p.get_text() for p in list(doc)[:10])
                if compact(oracle) != compact(expected):
                    raise ValueError(f"fixture mismatch: {path.name}: {oracle!r}")
                expected_ocr = ocr(doc, tool, root) if pages == 3 else []
            reference_raster = None
            for name, cmd in commands.items():
                result = worker(cmd, path)
                text = result["text"]
                row = {"reason": result["reason"], "hash_ok": result["filehash"] == hashlib.sha256(path.read_bytes()).hexdigest(),
                       "pages_ok": result["pages"] == pages, "text": text, "text_ok": compact(text) == compact(expected)}
                if pages == 3:
                    row["phrase_ok"] = "Для служебного пользования" in " ".join(text.split())
                if result["sliceb64"]:
                    with pdf.open(stream=base64.b64decode(result["sliceb64"], validate=True), filetype="pdf") as doc:
                        rasters = [p.get_pixmap(dpi=150).digest for p in doc]
                        if name == "control":
                            reference_raster = rasters
                        if name == "candidate":
                            row["same_render_as_control"] = rasters == reference_raster
                        if expected_ocr:
                            row["ocr"] = ocr(doc, tool, root)
                            row["ocr_equal_source"] = row["ocr"] == expected_ocr
                            row["ocr_caption_ok"] = "Проверка документа" in " ".join(row["ocr"][1].split())
                            row["ocr_phrase_ok"] = "Для служебного пользования" in " ".join(row["ocr"][0].split())
                rows[f"{path.stem}/{name}"] = row
        if args.check_scan:
            artifact_root = Path(__file__).resolve().parents[1] / "artifacts"
            scan = runpy.run_path(str(Path(__file__).with_name("profile-scan-folder.py")))["scan"]
            # Keep only the PDF fixtures in the scan root.
            folder = root / "input"
            folder.mkdir()
            for file in root.glob("*.pdf"):
                file.rename(folder / file.name)
            (folder / "broken.pdf").write_bytes(b"not a pdf")
            cases = {p: (hashlib.sha256(p.read_bytes()).hexdigest(),) for p in folder.glob("*.pdf")}
            baseline = None
            for name in ("control", "candidate"):
                exe = Path(commands[name][0])
                if not exe.is_relative_to(artifact_root):
                    raise ValueError("scan check requires isolated executables under artifacts")
                hits = {}
                scan(exe, folder, cases, hits=hits)
                if baseline is None:
                    baseline = hits
                rows[f"scan/{name}"] = {"found_expected": "dsp_official_use" in hits["Контрольный документ"],
                                        "hits_equal_control": hits == baseline, "hits": hits}
        check_limits(root, commands, rows)
    with args.output.open("x", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)
    for key, row in rows.items():
        print(key.encode("ascii", "backslashreplace").decode(),
              {k: v for k, v in row.items() if k not in ("ocr", "text", "hits")})
    if any(row.get("reason") or any(value is False for value in row.values()) for row in rows.values()):
        raise SystemExit("quality check failed; see the JSON report")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("python_worker", "control", "candidate", "output"):
        parser.add_argument(key, type=Path)
    parser.add_argument("--tesseract", type=Path, default=Path("C:/Program Files/Tesseract-OCR/tesseract.exe"))
    parser.add_argument("--check-scan", action="store_true", help="also compare local rule IDs via disposable scan_now")
    main(parser.parse_args())

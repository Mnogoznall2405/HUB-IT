"""Bounded local Tesseract reads for task files. No user paths, URLs or document cache."""
from __future__ import annotations

import base64
import io
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import threading

IMAGE_SUFFIXES = {".gif", ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}
_SLOTS = threading.BoundedSemaphore(2)
_MAX_PIXELS = 25_000_000


def read_page(data: bytes, *, pdf: bool, page: int, visual: bool = False) -> dict:
    # MuPDF is not thread safe. Use an isolated interpreter per read, bound
    # native recognition time and avoid passing the backend environment.
    if not _SLOTS.acquire(timeout=2):
        return {"status": "ocr_busy", "page": page, "partial": True}
    try:
        cmd = os.environ.get("SCAN_OCR_TESSERACT_CMD") or r"C:\Program Files\Tesseract-OCR\tesseract.exe"
        tessdata = Path(cmd).parent / "tessdata"
        env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "TEMP", "TMP", "LANG") if k in os.environ}
        env["OMP_THREAD_LIMIT"] = "1"
        process = subprocess.run(
            [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "pdf" if pdf else ("visual" if visual else "image"),
             str(page), str(tessdata)],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env,
            timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if process.returncode == 0:
            return json.loads(process.stdout.splitlines()[-1])
        output, status = process.stdout, "unreadable"
    except subprocess.TimeoutExpired as exc:
        output, status = exc.stdout or b"", "ocr_timeout"
    finally:
        _SLOTS.release()
    # If recognition stalls, the flushed page header still lets the caller
    # continue to the next page without retrying the bad scan forever.
    meta = {"page": page}
    if b"\n" in output:
        meta = json.loads(output.split(b"\n", 1)[0])
    return {**meta, "status": status, "partial": True}


def _scan(page, tessdata, number, count, native="", oversized=False):
    meta = {"page": number, "pages": count}
    if native:
        meta["text"] = "Текст PDF:\n" + native
    sys.stdout.buffer.write(json.dumps(meta, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()
    result = {"status": "too_large"} if oversized else _recognize(page, tessdata)
    if native:
        recognized = result.get("text", "")
        result["text"] = meta["text"] + ("\n\nOCR:\n" + recognized if recognized else "")
        if not recognized:
            result["partial"] = True
    return {**meta, **result}


def _gif_sheet(image):
    """Composite frames in playback order, OCR a bounded sample including both ends."""
    from PIL import Image

    width, height = image.size
    count = image.n_frames
    if count > 500 or width * height * count > 200_000_000:
        raise ValueError("animation too large")
    steps = min(count, 6)
    indices = [round(i * (count - 1) / max(1, steps - 1)) for i in range(steps)]
    columns = 2 if steps > 1 and width < 2 * height else 1
    rows = math.ceil(steps / columns)
    scale = min(1, 2400 / (columns * width), 2400 / (rows * height))
    w, h = max(1, round(width * scale)), max(1, round(height * scale))
    sheet = Image.new("RGB", ((w + 8) * columns, (h + 8) * rows), "white")
    duration = 0
    for i in range(count):
        image.seek(i)
        if image.size != (width, height):
            raise ValueError("unexpected frame size")
        duration += int(image.info.get("duration") or 0)
        if i not in indices:
            continue
        pos = indices.index(i)
        frame = image.convert("RGBA")
        frame.thumbnail((w, h))
        sheet.paste(frame, (pos % columns * (w + 8), pos // columns * (h + 8)), frame.getchannel("A"))
    return sheet, {
        "format": "GIF", "width": width, "height": height, "frames": count,
        "duration_ms": duration, "ocr_frames": [i + 1 for i in indices], "sampled": count > steps,
    }


def _image_page(doc, data, number, visual):
    from PIL import Image, ImageOps

    with Image.open(io.BytesIO(data), formats=["GIF", "PNG", "JPEG", "WEBP", "BMP", "TIFF"]) as image:
        count = image.n_frames if image.format == "TIFF" else 1
        if not 1 <= number <= count <= 500:
            raise ValueError("invalid page")
        image.seek(number - 1)
        if image.width * image.height > _MAX_PIXELS or max(image.size) > 16000:
            raise ValueError("image too large")
        meta = {}
        if image.format == "GIF":
            white, meta = _gif_sheet(image)
        else:
            image.thumbnail((3000, 3000))
            rgb = ImageOps.exif_transpose(image).convert("RGBA")
            white = Image.new("RGB", rgb.size, "white")
            white.paste(rgb, mask=rgb.getchannel("A"))
        stream = io.BytesIO()
        white.save(stream, format="PNG")
        page = doc.new_page(width=white.width / 2, height=white.height / 2)
        page.insert_image(page.rect, stream=stream.getvalue())
        if visual:
            preview = io.BytesIO()
            white.thumbnail((1280, 1280))
            white.save(preview, format="JPEG", quality=85)
            meta["_preview"] = base64.b64encode(preview.getvalue()).decode("ascii")
        return page, count, meta


def _recognize(page, tessdata):
    if not tessdata.is_absolute() or not all((tessdata / f"{lang}.traineddata").is_file() for lang in ("rus", "eng")):
        return {"status": "ocr_unavailable"}
    # Keep typical A4 scans near 200 dpi, including PDFs with unusual media boxes.
    width, height = page.rect.width, page.rect.height
    dpi = int(min(200, 72 * 4000 / max(width, height), 72 * math.sqrt(6_000_000 / (width * height))))
    if dpi < 1:
        return {"status": "too_large"}
    textpage = page.get_textpage_ocr(language="rus+eng", dpi=dpi, full=True, tessdata=str(tessdata))
    text = page.get_text(textpage=textpage).strip()
    return {"status": "read" if text else "no_text", "text": text, "ocr": True}


def _extract(data: bytes, pdf: bool, number: int, tessdata: Path, visual: bool = False) -> dict:
    import pymupdf

    pymupdf.TOOLS.mupdf_display_errors(False)
    pymupdf.TOOLS.mupdf_display_warnings(False)
    with (pymupdf.open(stream=data, filetype="pdf") if pdf else pymupdf.open()) as doc:
        if not pdf:
            page, count, meta = _image_page(doc, data, number, visual)
            return {**meta, **_scan(page, tessdata, number, count)}
        if not doc.is_pdf or doc.is_encrypted or not 1 <= number <= len(doc) <= 500:
            raise ValueError("invalid PDF")
        # Group consecutive text pages, stopping before a scan so the caller
        # can distinguish original text from potentially inaccurate OCR.
        parts = []
        size = 0
        for index in range(number - 1, len(doc)):
            page = doc[index]
            text = page.get_text().strip()
            images = page.get_image_info()
            if not text or (len(text) < 160 and any(
                pymupdf.Rect(img["bbox"]).get_area() > page.rect.get_area() * 0.4 for img in images
            )):
                if parts:
                    break
                oversized = any(img["width"] * img["height"] > _MAX_PIXELS for img in images)
                return _scan(page, tessdata, number, len(doc), text, oversized)
            parts.append(text)
            size += len(text)
            if size >= 9500:
                break
        return {"page": number, "last_page": number + len(parts) - 1, "pages": len(doc),
                "status": "read", "text": "\n\n".join(parts)}


if __name__ == "__main__":
    result = _extract(sys.stdin.buffer.read(), sys.argv[1] == "pdf", int(sys.argv[2]),
                      Path(sys.argv[3]), visual=sys.argv[1] == "visual")
    if len(result.get("text", "")) > 8 * 1024 * 1024:
        result = {"status": "too_large"}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))

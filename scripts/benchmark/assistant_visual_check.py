"""Visual regression check for explicitly pinned, local, synthetic Office fixtures.

From the repository root run python -B scripts/benchmark/assistant_visual_check.py
--synthetic .pytest_runtime/cases.json --out .pytest_runtime/visual-001
The JSON array contains {"id":"case1","file":".pytest_runtime/one.docx",
"sha256":"...", "pages":[["Expected whole line", "A01 2 50"],["Second page"]]}.
Each page needs at least one independently specified line. Repetitions count.
Requires LibreOffice, PyMuPDF and defusedxml. This is not a document sandbox.
Do not use with downloads, customer documents, or arbitrary workspaces.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from io import BytesIO
from zipfile import ZipFile

import pymupdf as pdf
from defusedxml.ElementTree import fromstring

ROOT = Path(__file__).resolve().parents[2]
OFFICE = Path("C:/Program Files/LibreOffice/program/soffice.com")
LIMIT = 8 * 1024**2
PROFILE = """<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">
<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
<prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Jobs/Jobs/org.openoffice.Office.Jobs:Job['UpdateCheck']/Arguments">
<prop oor:name="AutoCheckEnabled" oor:op="fuse"><value>false</value></prop>
</item>
</oor:items>"""


def local(name):
    path = Path(name)
    if path.anchor or ".." in path.parts or ":" in str(path) or path.parts[:1] != (".pytest_runtime",):
        raise ValueError("use repository-relative .pytest_runtime paths")
    current = ROOT
    for part in path.parts:
        current /= part
        if current.is_symlink() or current.is_junction():
            raise ValueError("links not permitted")
    return current


def bounded(path, limit):
    if not path.is_file() or path.stat().st_size > limit:
        raise ValueError("input file missing or too large")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("input too large")
    return data


# Only the small, passive fixture vocabulary is supported. Permit bounded
# arithmetic on local cells. Never hand a general formula or field to Office.
CELL = r"\$?[A-Z]{1,2}\$?[1-9][0-9]{0,3}"
NUMBER = rf"(?:{CELL}|[0-9]{{1,12}}(?:\.[0-9]{{1,8}})?)"
FORMULA = re.compile(rf"(?:{NUMBER}(?:[+*/-]{NUMBER})*|SUM\({CELL}:{CELL}\))", re.ASCII)
NAME = re.compile(rf"(?:[A-Za-zА-Яа-яЁё0-9_]+!)?{CELL}(?::{CELL})?")
PART = re.compile(
    r"(?:\[Content_Types\]\.xml|_rels/\.rels|docProps/(?:core|app|custom)\.xml|docProps/thumbnail\.jpeg"
    r"|customXml/(?:item(?:Props)?\d+\.xml|_rels/item\d+\.xml\.rels)"
    r"|(?:word|xl)/theme/theme\d+\.xml"
    r"|word/(?:document|styles(?:WithEffects)?|settings|webSettings|fontTable|numbering|header\d+|footer\d+)\.xml"
    r"|xl/(?:workbook|styles|calcChain|sharedStrings|worksheets/sheet\d+)\.xml"
    r"|(?:word/_rels/document|xl/_rels/workbook)\.xml\.rels)"
)


def preflight(data, suffix):
    with ZipFile(BytesIO(data)) as package:
        parts = package.infolist()
        names = {p.filename for p in parts}
        main = {".docx": "word/document.xml", ".xlsx": "xl/workbook.xml"}[suffix]
        if (len(parts) > 96 or len(parts) != len(names) or main not in names
                or sum(p.file_size for p in parts) > 4 * LIMIT):
            raise ValueError("unsupported package")
        for part in parts:
            if not PART.fullmatch(part.filename) or part.flag_bits & 1 or part.file_size > LIMIT:
                raise ValueError("unsupported package part")
            raw = package.read(part)
            if part.filename == "docProps/thumbnail.jpeg":
                continue
            root = fromstring(raw, forbid_dtd=True)
            for element in root.iter():
                tag = element.tag.split("}")[-1].lower()
                if tag in {"fldsimple", "instrtext", "fldchar", "object", "drawing", "altchunk",
                           "oleobject", "externallink", "hyperlink", "databinding", "control",
                           "formula", "formula1", "formula2", "connection", "pict", "attachedtemplate"}:
                    raise ValueError("unsupported dynamic object")
                if tag == "relationship":
                    target = element.get("Target", "")
                    if (element.get("TargetMode", "Internal") != "Internal" or "//" in target
                            or not re.fullmatch(r"[a-zA-Z0-9_./-]+", target)):
                        raise ValueError("non-local relationship")
                if tag == "override" or tag == "default":
                    if re.search("macro|activex|vba|oleobject", element.get("ContentType", ""), re.I):
                        raise ValueError("active content type")
                if tag in {"f", "definedname"}:
                    pattern = FORMULA if tag == "f" else NAME
                    literal = element.text or ""
                    if len(literal) > 160 or not pattern.fullmatch(literal):
                        raise ValueError("unsupported expression")


def convert(data, suffix, target):
    with tempfile.TemporaryDirectory(dir=target, prefix="scratch-") as name:
        work = Path(name)
        profile = work / "profile"
        (profile / "user").mkdir(parents=True)
        (profile / "user/registrymodifications.xcu").write_text(PROFILE, encoding="utf-8")
        source = work / ("fixture" + suffix)
        source.write_bytes(data)
        proc = subprocess.run(
            [str(OFFICE), "-env:UserInstallation=" + profile.as_uri(), "--headless", "--norestore",
             "--nologo", "--nodefault", "--nofirststartwizard", "--convert-to", "pdf",
             "--outdir", str(target), str(source)],
            cwd=work, timeout=60, stdin=subprocess.DEVNULL, capture_output=True,
            env={**os.environ, "TEMP": name, "TMP": name, "TMPDIR": name},
        )
        output = target / "fixture.pdf"
        if proc.returncode or not output.is_file() or output.stat().st_size > 2 * LIMIT:
            raise RuntimeError("no valid PDF from LibreOffice")
        return output


def normalize(text):
    return " ".join(text.split())


def visible_lines(page):
    # Calc places adjacent cells in separate PDF text blocks. Merge only
    # geometrically aligned words, never across pages or remote baselines.
    words = page.get_text("words", clip=pdf.INFINITE_RECT())
    groups = []
    for word in sorted(words, key=lambda w: (w[1] + w[3], w[0])):
        y = (word[1] + word[3]) / 2
        if not groups or abs(y - groups[-1][0]) > 3:
            groups.append((y, []))
        groups[-1][1].append(word)
    return words, [normalize(" ".join(w[4] for w in sorted(group))) for _, group in groups]


def inspect_page(page, expected, target):
    if max(page.rect.width, page.rect.height) > 1600:
        raise ValueError("page larger than benchmark limit")
    image = page.get_pixmap(matrix=pdf.Matrix(1.5, 1.5), alpha=False)
    image.save(str(target / f"page-{page.number + 1}.png"))
    gray = page.get_pixmap(colorspace=pdf.csGRAY, alpha=False)
    ink = sum(x < 220 for x in gray.samples)
    words, lines = visible_lines(page)
    issues = []
    if not words or ink < 10:
        issues.append("empty_page")
    if any(w[0] < -1 or w[1] < -1 or w[2] > page.rect.width + 1 or w[3] > page.rect.height + 1 for w in words):
        issues.append("out_of_bounds")
    if any(re.search(r"#{3,}|#(?:REF!|VALUE!|N/A|DIV/0!|NAME\?|NUM!)|Err:\s*\d+|\ufffd|\{\{", line)
           for line in lines):
        issues.append("overflow_or_unresolved_value")
    if any(g[1] == 0 for span in page.get_texttrace() for g in span["chars"]):
        issues.append("missing_glyph")
    # Match the expected lines as an ordered subsequence. Allow natural
    # headers, page numbers and additional captions in the PDF.
    start = 0
    for index, line in enumerate(expected, 1):
        try:
            start = lines.index(normalize(line), start) + 1
        except ValueError:
            issues.append(f"missing_split_or_misplaced_line_{index}")
    return {"page": page.number + 1, "word_count": len(words), "ink_pixels": ink,
            "lines_checked": len(expected), "issues": issues}


def check(case, target):
    path = local(case["file"])
    data = bounded(path, LIMIT)
    digest = hashlib.sha256(data).hexdigest()
    if digest != case["sha256"] or path.suffix not in {".docx", ".xlsx"}:
        raise ValueError("unapproved file or digest")
    expected = case["pages"]
    if not isinstance(expected, list) or not 1 <= len(expected) <= 16 or not all(
        isinstance(lines, list) and lines and all(isinstance(s, str) and s.strip() for s in lines)
        for lines in expected
    ):
        raise ValueError("expected non-empty lines on every page")
    preflight(data, path.suffix)
    target.mkdir()
    start = time.perf_counter()
    output = convert(data, path.suffix, target)
    rendered = time.perf_counter()
    issues = []
    with pdf.open(output) as document:
        if not 1 <= len(document) <= 16:
            raise ValueError("page count outside benchmark limits")
        if len(document) != len(expected):
            issues.append("unexpected_page_break_or_count")
        pages = [inspect_page(p, expected[p.number] if p.number < len(expected) else [], target)
                 for p in document]
    return {"sha256": digest, "render_ms": round(1000 * (rendered - start)),
            "inspect_ms": round(1000 * (time.perf_counter() - rendered)),
            "pages": pages, "issues": issues, "ok": not issues and not any(p["issues"] for p in pages)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic", required=True, help="pinned local JSON fixture manifest")
    parser.add_argument("--out", required=True, help="new directory in .pytest_runtime")
    args = parser.parse_args()
    cases = json.loads(bounded(local(args.synthetic), 128 * 1024).decode("utf-8-sig"))
    if not isinstance(cases, list) or not 1 <= len(cases) <= 20:
        parser.error("expect 1 to 20 fixtures")
    ids = [case["id"] for case in cases]
    if not all(re.fullmatch(r"[a-z0-9_-]{1,48}", item) for item in ids) or len(set(ids)) != len(ids):
        parser.error("case ids must be unique and simple")
    target = local(args.out)
    target.mkdir(parents=True, exist_ok=False)
    report = {}
    for case in cases:
        key = case["id"]
        try:
            report[key] = check(case, target / key)
        except Exception as error:
            report[key] = {"ok": False, "error": type(error).__name__,
                           "reason": str(error) if type(error) in (ValueError, RuntimeError) else "check failed"}
        print(key, "PASS" if report[key]["ok"] else "FAIL", flush=True)
    (target / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    return int(any(not item["ok"] for item in report.values()))


if __name__ == "__main__":
    raise SystemExit(main())

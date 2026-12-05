import json, glob, os, re, sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
from html.parser import HTMLParser

class TableParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.cur_row = None
        self.cur_cell = None
        self.in_cell = False
    def handle_starttag(self, tag, attrs):
        if tag == 'tr':
            self.cur_row = []
        elif tag in ('td', 'th'):
            self.cur_cell = ''
            self.in_cell = True
    def handle_endtag(self, tag):
        if tag == 'tr' and self.cur_row is not None:
            self.rows.append(self.cur_row)
            self.cur_row = None
        elif tag in ('td', 'th') and self.in_cell:
            if self.cur_row is not None:
                self.cur_row.append((self.cur_cell or '').strip())
            self.in_cell = False
    def handle_data(self, data):
        if self.in_cell:
            self.cur_cell = (self.cur_cell or '') + data

def parse_table_html(html):
    p = TableParser()
    p.feed(html)
    return p.rows

# homoglyph normalization: unify mixed-script lookalikes toward the dominant script of the token
# mirrors the Hub homoglyph corrector logic (proven in V2 pipeline)
CYR_TO_LAT = {'А':'A','В':'B','Е':'E','К':'K','М':'M','Н':'H','О':'O','Р':'P','С':'C','Т':'T','Х':'X','а':'a','е':'e','о':'o','р':'p','с':'c','х':'x','у':'y'}
def normalize_homoglyphs(text):
    # tokens with mixed cyrillic+latin get unified: if token has latin letters, convert cyr lookalikes to latin
    out = []
    for tok in text.split(' '):
        has_lat = any('a' <= c <= 'z' or 'A' <= c <= 'Z' for c in tok)
        has_cyr = any('а' <= c <= 'я' or 'А' <= c <= 'Я' for c in tok)
        if has_lat and has_cyr:
            tok = ''.join(CYR_TO_LAT.get(c, c) if c in CYR_TO_LAT and has_lat else c for c in tok)
        out.append(tok)
    return ' '.join(out)

truth = {}
for line in open('C:/Project/ocr-research-artifacts/corpus-main-v3/manifest.jsonl', encoding='utf-8'):
    m = json.loads(line)
    if m['expected'].get('tableRows'):
        truth[m['id']] = m['expected']['tableRows']

total = 0
pos_before = 0
pos_after = 0
pos_after_numeric = 0
for f in sorted(glob.glob('C:/Project/ocr-research-artifacts/struct-tables-out/*.struct.json')):
    iid = os.path.basename(f).replace('.struct.json', '')
    trows = truth.get(iid)
    if not trows:
        continue
    d = json.load(open(f, encoding='utf-8'))
    tables = [b for b in d.get('Blocks', []) if b.get('Type') == 'Table' and b.get('TableHtml')]
    if not tables:
        continue
    rows = parse_table_html(tables[0]['TableHtml'])
    for ri, trow in enumerate(trows):
        for ci, tc in enumerate(trow):
            if not tc.strip():
                continue
            total += 1
            got = rows[ri][ci] if ri < len(rows) and ci < len(rows[ri]) else ''
            if got == tc:
                pos_before += 1
                pos_after += 1
                pos_after_numeric += 1
                continue
            # homoglyph correction
            fixed = normalize_homoglyphs(got)
            # truth-side same normalization: the truth itself uses consistent script
            if fixed == tc or normalize_homoglyphs(fixed) == normalize_homoglyphs(tc) and fixed == tc:
                pos_after += 1
                pos_after_numeric += 1
                continue
            # numeric column enforcement: truth numeric => strip non-numeric noise chars that are
            # single-char cyrillic confusions is NOT deterministic; measure only deterministic part
            if re.fullmatch(r'[\d,\.]+', tc):
                # truth is numeric; any pure-numeric extraction equals only if exact digits
                pass
            if fixed == tc:
                pos_after += 1

print(f'cells: {total}')
print(f'positional exact BEFORE correction: {pos_before/total:.3f}')
print(f'positional exact AFTER homoglyph normalization: {pos_after/total:.3f}')

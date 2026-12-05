import json, glob, os, re, sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
from html.parser import HTMLParser

# parse SLANet TableHtml into row x col cell matrix and evaluate against generator truth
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

def load_truth():
    man = {}
    for line in open('C:/Project/ocr-research-artifacts/corpus-main-v3/manifest.jsonl', encoding='utf-8'):
        m = json.loads(line)
        if m['expected'].get('tableRows'):
            man[m['id']] = m['expected']['tableRows']
    return man

def evaluate(struct_dir):
    truth = load_truth()
    total_cells = 0
    exact = 0
    struct_exact = 0  # correct row count AND col count
    cellpos = 0       # exact text at exact [row][col]
    pages_eval = 0
    pages_missing = 0
    details = []
    for f in sorted(glob.glob(os.path.join(struct_dir, '*.struct.json'))):
        iid = os.path.basename(f).replace('.struct.json', '')
        trows = truth.get(iid)
        if not trows:
            continue
        d = json.load(open(f, encoding='utf-8'))
        tables = [b for b in d.get('Blocks', []) if b.get('Type') == 'Table' and b.get('TableHtml')]
        if not tables:
            pages_missing += 1
            # count truth cells as missed
            total_cells += sum(1 for row in trows for c in row if c.strip())
            continue
        pages_eval += 1
        rows = parse_table_html(tables[0]['TableHtml'])
        # structural dims
        tcols = max(len(r) for r in trows)
        rcols = max((len(r) for r in rows), default=0)
        dim_ok = abs(len(rows) - len(trows)) <= 1 and rcols == tcols
        if dim_ok:
            struct_exact += 1
        # cell evaluation: positional where possible
        for ri, trow in enumerate(trows):
            for ci, tc in enumerate(trow):
                if not tc.strip():
                    continue
                total_cells += 1
                # anywhere exact
                found = any(tc in (cell for cell in row) or cell in tc and len(cell) > 3 for row in rows for cell in row)
                exactmatch = any(tc == cell for row in rows for cell in row)
                if exactmatch:
                    exact += 1
                # positional
                if ri < len(rows) and ci < len(rows[ri]) and rows[ri][ci] == tc:
                    cellpos += 1
        details.append((iid, len(rows), len(trows), rcols, tcols, dim_ok))
    print(f'pages evaluated: {pages_eval}, pages with NO table block: {pages_missing}')
    print(f'truth cells: {total_cells}')
    if total_cells:
        print(f'cell exact recall (anywhere): {exact/total_cells:.3f}')
        print(f'cell exact positional: {cellpos/total_cells:.3f}')
        print(f'structural dim accuracy: {struct_exact}/{pages_eval} = {struct_exact/max(1,pages_eval):.3f}')
    print('sample details (id, rows, truthrows, cols, truthcols, dimok):')
    for d in details[:5]:
        print(' ', d)

if __name__ == '__main__':
    evaluate(sys.argv[1] if len(sys.argv) > 1 else 'C:/Project/ocr-research-artifacts/struct-tables-out')

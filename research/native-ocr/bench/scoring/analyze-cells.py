import sys, io, json, os
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

# per-cell evidence: where upstream is wrong, does the LiteONNX alt fix it?
# joins cells-out.jsonl (per-cell upstream/alt/corrected) with corpus truth
out_path = 'C:/Project/ocr-research-artifacts/cells-out.jsonl'
manifest_path = 'C:/Project/ocr-research-artifacts/corpus-main-v3/manifest.jsonl'

pages = {}
with open(out_path, encoding='utf-8', errors='replace') as f:
    for line in f:
        line = line.strip()
        if line:
            pages[json.loads(line)['imageId']] = json.loads(line)

truth_by_id = {}
with open(manifest_path, encoding='utf-8') as mf:
    for line in mf:
        line = line.strip()
        if not line:
            continue
        item = json.loads(line)
        exp = item.get('expected', {})
        truth_by_id[item['id']] = exp.get('tableRows', [])

stats = {
    'cells_total': 0, 'rerecognized': 0, 'alt_nonempty': 0,
    'upstream_wrong_alt_right': 0, 'upstream_wrong_alt_wrong': 0,
    'upstream_right_alt_wrong': 0, 'both_right': 0, 'upstream_wrong_no_alt': 0,
    'applied': 0
}
examples = {'alt_fixes': [], 'alt_breaks': []}

for pid, page in pages.items():
    truth_rows = truth_by_id.get(pid)
    if not truth_rows:
        continue
    for tbl in page.get('tables', []):
        cells = tbl.get('cells') or []
        # build truth lookup row,col -> text (flattened row-major, single table assumption per corpus)
        flat_truth = [c for row in truth_rows for c in row]
        for c in cells:
            stats['cells_total'] += 1
            idx = None
            # cells have Row/Column keys serialized as 'Row'? json serializer uses camelCase? .NET default: PascalCase as-is
            # python dict keys come as written: 'Row','Column' or 'row','column' — handle both
            r = c.get('row', c.get('Row'))
            col = c.get('column', c.get('Column'))
            up = c.get('upstream', '') or ''
            alt = c.get('alt') or ''
            corr = c.get('corrected', '') or ''
            has_alt = c.get('alt') is not None
            if has_alt:
                stats['rerecognized'] += 1
                if alt.strip():
                    stats['alt_nonempty'] += 1
            # truth for this position — rows in truth are arrays; index by r/col if in range
            try:
                tval = truth_rows[r][col]
            except Exception:
                continue
            def norm(s):
                return ' '.join((s or '').split()).strip()
            up_ok = norm(up) == norm(tval)
            corr_ok = norm(corr) == norm(tval)
            alt_ok = norm(alt) == norm(tval) if has_alt else None
            if norm(corr) != norm(up) and corr_ok and not up_ok:
                stats['applied'] += 1
            if not up_ok and not corr_ok:
                if has_alt and alt_ok:
                    stats['upstream_wrong_alt_right'] += 1
                    if len(examples['alt_fixes']) < 8:
                        examples['alt_fixes'].append({'id': pid, 'rc': [r, col], 'truth': norm(tval), 'upstream': norm(up), 'alt': norm(alt)})
                elif has_alt:
                    stats['upstream_wrong_alt_wrong'] += 1
                else:
                    stats['upstream_wrong_no_alt'] += 1
            elif corr_ok:
                if has_alt and not alt_ok:
                    stats['upstream_right_alt_wrong'] += 1
                    if len(examples['alt_breaks']) < 5:
                        examples['alt_breaks'].append({'id': pid, 'rc': [r, col], 'truth': norm(tval), 'corrected': norm(corr), 'alt': norm(alt)})
                else:
                    stats['both_right'] += 1

print(json.dumps(stats, ensure_ascii=False, indent=1))
print('--- alt fixes (upstream wrong, alt right) ---')
for e in examples['alt_fixes']:
    print(json.dumps(e, ensure_ascii=False))
print('--- alt breaks (corrected right, alt wrong) ---')
for e in examples['alt_breaks']:
    print(json.dumps(e, ensure_ascii=False))

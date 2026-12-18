import fs from 'node:fs';
const CYCLE = 'audit/frontend/evidence/cycle12';
const data = JSON.parse(fs.readFileSync('audit/frontend/ISSUES.json', 'utf8'));
const chunk = JSON.parse(fs.readFileSync(`${CYCLE}/chunk_3.json`, 'utf8'));
const byId = new Map(data.issues.map((i) => [i.id, i]));
const out = [];
for (const c of chunk) {
  const i = byId.get(c.id);
  out.push(`\n## ${i.id} [${i.severity}/${i.status}] ${i.title}`);
  out.push(`file: ${i.file} | lines: ${i.lines || '(none)'}`);
  const file = `${i.file}`;
  if (!i.file || !fs.existsSync(file)) { out.push('(no file)'); continue; }
  const text = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const ranges = [];
  for (const m of String(i.lines || '').matchAll(/(\d+)(?:\s*-\s*(\d+))?/g)) {
    const a = Number(m[1]); const b = m[2] ? Number(m[2]) : a;
    if (a > 0 && a <= text.length) ranges.push([Math.max(1, a - 5), Math.min(text.length, b + 5)]);
  }
  const merged = [];
  for (const r of ranges.sort((x, y) => x[0] - y[0])) {
    if (merged.length && r[0] <= merged[merged.length - 1][1] + 2) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], r[1]);
    else merged.push([...r]);
  }
  for (const [a, b] of merged.slice(0, 3)) {
    out.push(`--- ${a}-${b}`);
    for (let n = a; n <= b; n++) out.push(`${n}: ${text[n - 1]}`);
  }
}
fs.writeFileSync(`${CYCLE}/code_3.md`, out.join('\n'), 'utf8');
console.log('code_3.md', out.length, 'lines');

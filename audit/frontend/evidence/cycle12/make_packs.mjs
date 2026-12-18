import fs from 'node:fs';
const dir = 'audit/frontend/evidence/cycle12';
const data = JSON.parse(fs.readFileSync('audit/frontend/ISSUES.json', 'utf8'));
const byId = new Map(data.issues.map((i) => [i.id, i]));
for (let n = 1; n <= 8; n++) {
  const chunk = JSON.parse(fs.readFileSync(`${dir}/chunk_${n}.json`, 'utf8'));
  const lines = [];
  for (const c of chunk) {
    const i = byId.get(c.id);
    if (!i) { lines.push(`## ${c.id} MISSING IN REGISTRY`); continue; }
    const ev = (i.evidence || []).map((e) => String(e).replace(/\s+/g, ' ').slice(0, 220)).join(' || ');
    lines.push(`## ${i.id} [${i.severity}/${i.status}] ${i.title}`);
    lines.push(`file: ${i.file || '(none)'} | lines: ${i.lines || '(none)'}`);
    if (i.fileNote) lines.push(`fileNote: ${i.fileNote}`);
    lines.push(`evidence: ${ev}`);
    lines.push('');
  }
  fs.writeFileSync(`${dir}/pack_${n}.md`, lines.join('\n'), 'utf8');
  console.log(`pack_${n}.md`, lines.length, 'lines');
}

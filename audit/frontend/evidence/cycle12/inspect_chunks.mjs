import fs from 'node:fs';
const dir = 'audit/frontend/evidence/cycle12';
for (let n = 1; n <= 8; n++) {
  const p = `${dir}/chunk_${n}.json`;
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const arr = Array.isArray(raw) ? raw : (raw.issues || raw.items || []);
  console.log(n, arr.length, arr[0]?.id, arr[arr.length - 1]?.id, Object.keys(raw).slice(0, 5).join(','));
}
const all = [];
for (let n = 1; n <= 8; n++) {
  const raw = JSON.parse(fs.readFileSync(`${dir}/chunk_${n}.json`, 'utf8'));
  const arr = Array.isArray(raw) ? raw : (raw.issues || raw.items || []);
  all.push(...arr.map((x) => x.id));
}
const registry = JSON.parse(fs.readFileSync('audit/frontend/ISSUES.json', 'utf8')).issues.map((x) => x.id);
const missing = registry.filter((id) => !all.includes(id));
const extra = all.filter((id) => !registry.includes(id));
console.log('registry', registry.length, 'chunked', all.length, 'unique', new Set(all).size);
console.log('missing', missing.length, missing.slice(0, 20).join(','));
console.log('extra', extra.length, extra.slice(0, 10).join(','));

// Run from an isolated .codex_tmp/<lab>/WEB-itinvent/frontend, never the live tree.
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const label = process.argv[2];
if (!/^(before|after)$/.test(label) || !process.cwd().replaceAll('\\', '/').includes('/.codex_tmp/')
    || ['.', '../..'].some(dir => readdirSync(dir).some(name => name.startsWith('.env')))) {
  throw Error('Expected a clean isolated frontend and label before|after');
}
async function measure() {
  for (const key of Object.keys(process.env)) if (/^VITE_/i.test(key)) delete process.env[key];
  const flags = { VITE_CHAT_ENABLED: '1', VITE_CHAT_WS_ENABLED: '1', VITE_TASK_DISCUSSION_CHAT_ENABLED: '1' };
  Object.assign(process.env, flags, { NODE_ENV: 'production' });
  const { build, version } = await import(pathToFileURL(resolve('node_modules/vite/dist/node/index.js')));
  // stampedServiceWorker.closeBundle runs even with write:false. Only stamp disposable copies.
  const outDir = mkdtempSync(resolve('../../sw-'));
  for (const name of ['sw.js', 'manifest.webmanifest']) copyFileSync(`public/${name}`, `${outDir}/${name}`);
  const { output } = await build({ logLevel: 'warn', build: { write: false, outDir } });
  if (existsSync('dist')) throw Error('Unexpected dist in lab');
  const manifest = JSON.parse(output.find(item => item.fileName === '.vite/manifest.json').source);
  const chunks = Object.fromEntries(output.filter(item => item.type === 'chunk').map(item => [item.fileName, item]));
  const graph = {};
  for (const [key, entry] of Object.entries(manifest)) {
    const chunk = chunks[entry.file];
    if (!chunk) continue;
    graph[key] = {
      file: entry.file, bytes: Buffer.byteLength(chunk.code), gzip: gzipSync(chunk.code).length,
      imports: entry.imports ?? [], dynamic: entry.dynamicImports ?? [],
      chatSources: Object.keys(chunk.modules).filter(id => /\/src\/(components|pages)\/chat\//.test(id))
        .map(id => id.slice(id.lastIndexOf('/src/') + 1)).sort(),
    };
  }
  return { node: process.version, vite: version, flags, graph };
}
const replay = process.argv.includes('--replay');
const file = `../../${label}.json`;
const profile = replay ? JSON.parse(readFileSync(file, 'utf8')) : await measure();
const { graph } = profile;
function closure(...roots) {
  const visited = new Set();
  function visit(key) {
    if (visited.has(key)) return;
    if (!graph[key]) throw Error(`Unknown manifest key ${key}`);
    visited.add(key);
    graph[key].imports.forEach(visit);
  }
  roots.forEach(visit);
  return [...visited].sort();
}
function totals(keys) {
  const sum = field => keys.reduce((n, key) => n + graph[key][field], 0);
  return { count: keys.length, bytes: sum('bytes'), gzip: sum('gzip'), keys };
}
function containing(source) {
  const key = Object.keys(graph).find(name => graph[name].chatSources.includes(source));
  if (!key) throw Error(`Missing module: ${source}`);
  return key;
}
const page = containing('src/pages/chat/ChatPageContent.jsx');
const dialogs = containing('src/components/chat/ChatDialogs.jsx');
const sections = Object.keys(graph).filter(key =>
  graph[key].chatSources.includes('src/pages/chat/ChatPageDialogsSection.jsx'));
const route = 'src/pages/chat/Chat.jsx';
const shell = ['index.html', 'src/components/layout/MainLayoutRouteShell.jsx',
  'src/components/layout/AuthenticatedBootstraps.jsx', 'src/components/chat/calls/ChatCallsProvider.jsx'];
const cold = closure(...shell, route);
const shared = closure(...shell);
const extra = (...roots) => totals(closure(dialogs, ...sections, ...roots).filter(key => !cold.includes(key)));
const scenarios = {
  page: totals([page]), route: totals(closure(route)), shell: totals(shared),
  cold: totals(cold), warm: totals(cold.filter(key => !shared.includes(key))),
  dialogsExtra: extra(),
  mediaExtra: extra(containing('src/components/chat/ChatMediaPreviewDialog.jsx')),
  editorExtra: extra(containing('src/components/chat/ChatImageEditorDialog.jsx')),
  all: totals(Object.keys(graph)),
};
console.table(Object.entries(scenarios).map(([name, { count, bytes, gzip }]) => ({ name, count, bytes, gzip })));
if (!replay) writeFileSync(file, JSON.stringify({ ...profile, scenarios }, null, 2));

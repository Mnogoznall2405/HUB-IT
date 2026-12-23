// Dependency-free read-only guard for the built frontend before IIS publication.
// Usage: node scripts/iis/check-frontend-routes.mjs <distPath> [installedSitePath] [--rollback]
//
// - Verifies index.html matches the Vite manifest entry and that the compiled
//   entry chunk still carries the direct unconditional route elements for
//   /chat and /chat/open (the historical missing-env regression compiled them
//   into a conditional ternary while keeping every lazy chunk present).
// - With an installed site path (copy-only overlay staging), chunks missing in
//   the source dist are read from the installed tree, matching robocopy /E
//   overlay behavior. Never trust the destination with -Mirror.
// - --rollback is only meaningful for copy-only rollback artifacts built before
//   this guard existed: it bypasses ONLY the direct-child shape check, never
//   the asset integrity, manifest, or route presence checks.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const rollback = argv.includes('--rollback');
const positional = argv.filter((item) => item !== '--rollback');
const [source, installed] = positional;

if (!source) {
  console.error('Usage: node check-frontend-routes.mjs <distPath> [installedSitePath] [--rollback]');
  process.exit(2);
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function asset(name) {
  if (!/^assets\/[A-Za-z0-9._-]+\.js$/.test(name)) throw new Error('Invalid Vite entry: ' + name);
  const file = installed && !existsSync(join(source, name)) ? join(installed, name) : join(source, name);
  if (!statSync(file).isFile() || !statSync(file).size) throw new Error('Missing frontend chunk: ' + name);
  return file;
}

const html = readFileSync(join(source, 'index.html'), 'utf8');
const manifestFile = '.vite/manifest.json';
const root = installed && !existsSync(join(source, manifestFile)) ? installed : source;
const manifest = JSON.parse(readFileSync(join(root, manifestFile), 'utf8'));
const entry = manifest['index.html'];
const script = html.match(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']/i)?.[1];
if (!entry?.isEntry || !script?.endsWith('/' + entry.file)) throw new Error('index.html does not match the Vite manifest');
const code = readFileSync(asset(entry.file), 'utf8');
const routes = new Map([['Chat', '/chat'], ['ChatOpen', '/chat/open'], ['Tasks', '/tasks'], ['Mail', '/mail'], ['AiAgent', '/ai-agent']]);
const lazy = entry.dynamicImports.map((key) => manifest[key]);
for (const [name, path] of routes) {
  const chunk = lazy.find((item) => item?.name === name);
  if (!chunk || !code.includes(`path:"${path}"`)) throw new Error(`Missing frontend route: ${path}`);
  asset(chunk.file);
}

// Asset-only overlay staging: when neither the entry html nor the manifest
// changes relative to the installed tree, the compiled entry is byte-identical
// to the already published one, so the direct-child shape cannot regress.
const overlayUnchanged = Boolean(
  installed
  && readText(join(installed, 'index.html')) === html
  && readText(join(installed, manifestFile)) === readText(join(root, manifestFile))
  && readText(join(installed, entry.file)) === code,
);

if (!rollback && !overlayUnchanged) {
  // Verified against the actual Vite/esbuild output: /chat carries its handle
  // right after the path, /chat/open goes straight to the element. The missing-env
  // regression compiled both as `<cond>?<runtime>(Y,{path:...})` ternaries instead.
  for (const [path, nextKey] of [['/chat', 'handle'], ['/chat/open', 'element']]) {
    const directChild = new RegExp(
      `[,\\[]\\s*[\\w$]+(?:\\.[\\w$]+)*\\(\\s*[\\w$]+\\s*,\\s*\\{\\s*path:\\s*["']${path}["']\\s*,\\s*${nextKey}:`,
    );
    if (!directChild.test(code)) {
      throw new Error(`Frontend route ${path} is not compiled as an unconditional direct element`);
    }
  }
} else if (rollback) {
  console.warn('check-frontend-routes: --rollback artifact, skipping only the direct-child route shape check');
} else if (overlayUnchanged) {
  console.warn('check-frontend-routes: asset-only overlay (unchanged entry), skipping the direct-child route shape check');
}

console.log('check-frontend-routes: OK');

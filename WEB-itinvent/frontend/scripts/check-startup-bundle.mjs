#!/usr/bin/env node
/**
 * Production-dist checker for HUB login startup graph.
 * Fails on actual dist output, not vite.config.js source text.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distRoot = resolve(frontendRoot, process.env.HUB_DIST_DIR || 'dist');

const fail = (message) => {
  throw new Error(message);
};

const readText = (filePath) => readFileSync(filePath, 'utf8');

// Vite identifies dependencies by manifest key. A static edge includes the
// target in the same load, even if another module also imports it lazily.
const walkImports = (manifest, roots, includeDynamic = false) => {
  const seen = new Set(roots);
  for (const key of seen) {
    const chunk = manifest[key];
    if (!chunk?.file) fail(`Missing Vite manifest entry: ${key}`);
    for (const next of chunk.imports || []) seen.add(next);
    if (includeDynamic) {
      for (const next of chunk.dynamicImports || []) seen.add(next);
    }
  }
  return [...seen];
};

const parseIndexHtml = (html) => {
  const moduleScripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  const preloads = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/gi)]
    .map((m) => m[1]);
  const styles = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/gi)]
    .map((m) => m[1]);
  return { moduleScripts, preloads, styles };
};

const basenameOfHref = (href) => decodeURIComponent(String(href).split('/').pop() || '');

const loadAsset = (root, href) => {
  if (!/^assets\/[\w.-]+\.js$/.test(href)) fail(`Invalid Vite asset: ${href}`);
  const filePath = join(root, href);
  const stat = statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) {
    fail(`Missing or empty dist asset: ${href}`);
  }
  return filePath;
};

export const checkStartupBundle = (root = distRoot) => {
  const htmlPath = join(root, 'index.html');
  if (!existsSync(htmlPath)) {
    fail(`dist/index.html not found at ${htmlPath}`);
  }
  const html = readText(htmlPath);
  const { moduleScripts, preloads, styles } = parseIndexHtml(html);
  const preloadNames = preloads.map(basenameOfHref).join(' ');
  if (/recharts/i.test(preloadNames)) {
    fail(`index.html modulepreload includes recharts: ${preloadNames}`);
  }
  if (/emoji-picker/i.test(preloadNames)) {
    fail(`index.html modulepreload includes emoji-picker: ${preloadNames}`);
  }

  if (moduleScripts.length < 1) {
    fail('index.html has no module script');
  }
  const manifestPath = join(root, '.vite', 'manifest.json');
  if (!existsSync(manifestPath)) fail(`Vite manifest not found at ${manifestPath}`);
  const manifest = JSON.parse(readText(manifestPath));
  const htmlEntry = manifest['index.html'];
  if (htmlEntry?.file !== `assets/${basenameOfHref(moduleScripts[0])}`) {
    fail('index.html does not match the Vite manifest');
  }
  const entry = loadAsset(root, htmlEntry.file);

  const reachable = walkImports(manifest, ['index.html'], true);
  const findChunk = (name) => {
    const key = reachable.find((id) => manifest[id].name === name);
    if (!key) fail(`Production build lost reachable ${name} chunk`);
    return key;
  };
  const login = findChunk('Login');
  const panel = findChunk('ChatEmojiPanel');
  const analytics = findChunk('TasksAnalyticsCharts');
  const pickers = reachable.filter((key) => /(?:^|\/)emoji-picker-react(?:\/|\.)/.test(key)
    || /\/emoji-picker-react[.-]/.test(manifest[key].file));
  if (!pickers.length) fail('Production build lost emoji-picker-react chunk');
  const emojiChunks = pickers.map((key) => loadAsset(root, manifest[key].file));
  const analyticsChunk = loadAsset(root, manifest[analytics].file);
  loadAsset(root, manifest[login].file);
  loadAsset(root, manifest[panel].file);

  const indexTree = walkImports(manifest, ['index.html']);
  const startup = new Set([...indexTree, ...walkImports(manifest, [login])]);
  const importsDynamically = (sources, target) => sources.some((key) => manifest[key].dynamicImports?.includes(target));
  if (!htmlEntry.dynamicImports?.includes(login) || indexTree.includes(login)) {
    fail('Production build lost Login dynamic import');
  }
  if (startup.has(analytics) || !importsDynamically(reachable, analytics)) {
    fail('Production build lost TasksAnalyticsCharts dynamic import');
  }
  const analyticsCode = readText(analyticsChunk);
  if (!/recharts|AreaChart|ResponsiveContainer/.test(analyticsCode)) {
    fail('Tasks analytics chunk does not appear to contain recharts');
  }
  const entryCode = readText(entry);
  if (/recharts-legend-icon|recharts-responsive-container|from ["']recharts["']|node_modules\/recharts/.test(entryCode)) {
    fail('Login entry contains recharts modules');
  }
  if (/emoji-picker-react/.test(entryCode) && !/import\(["'][^"']*emoji-picker/.test(entryCode)) {
    fail('Login entry contains emoji-picker-react');
  }

  // The picker can be launched by a statically imported tab of the panel.
  // An unrelated dynamic import elsewhere in the chat is insufficient.
  const panelTree = walkImports(manifest, [panel]);
  if (pickers.some((key) => startup.has(key) || panelTree.includes(key))) {
    fail('index.html, Login or ChatEmojiPanel eagerly imports emoji-picker-react');
  }
  if (!pickers.some((key) => importsDynamically(panelTree, key))) {
    fail('ChatEmojiPanel chunk lost its dynamic emoji import');
  }

  if (styles.length < 1) {
    fail('index.html has no initial stylesheet');
  }

  return {
    ok: true,
    dist: root,
    entry: basenameOfHref(htmlEntry.file),
    preloads,
    analyticsChunks: [relative(root, analyticsChunk)],
    emojiChunks: emojiChunks.map((file) => relative(root, file)),
  };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkStartupBundle();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

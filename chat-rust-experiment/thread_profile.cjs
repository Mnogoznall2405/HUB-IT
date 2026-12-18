// Component-only Chromium rehearsal. No server, credentials, production data or dist/.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const { chromium } = require('playwright');

const repo = path.resolve(__dirname, '..');
const scratch = path.join(repo, '.codex_tmp');
const deps = path.dirname(path.dirname(require.resolve('react/package.json')));
const sidebar = process.argv.includes('--sidebar');
const entry = fs.readFileSync(path.join(__dirname, sidebar ? 'sidebar_profile.jsx' : 'thread_profile.jsx'), 'utf8');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const pct = xs => {
  const ordered = [...xs].sort((a, b) => a - b);
  return [50, 95, 99].map(p => +ordered[Math.ceil(p * ordered.length / 100) - 1].toFixed(3));
};

async function bundle(src, profiling) {
  const build = await esbuild.build({
    stdin: { contents: entry, resolveDir: src, loader: 'jsx' },
    bundle: true, write: false, minify: true, jsx: 'automatic', platform: 'browser',
    nodePaths: [deps], logLevel: 'silent', metafile: true,
    loader: { '.js': 'jsx', '.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl' },
    define: {
      'process.env.NODE_ENV': '"production"', 'import.meta.env': '{"VITE_CHAT_ENABLED":"1"}',
    },
    plugins: [{
      name: 'lab',
      setup(build) {
        // MUI 5 deep imports otherwise resolve to CommonJS default wrappers.
        build.onResolve({ filter: /^@mui\/icons-material\/\w+$/ }, ({ path: id }) => ({
          path: path.join(deps, '@mui/icons-material/esm', `${path.basename(id)}.js`),
        }));
        // The API facade and lazy dialogs are not exercised by plain text rows.
        build.onResolve({ filter: /\/api\/client$/ }, () => ({ path: 'client', namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'module.exports = { API_V1_BASE: "/api/v1", chatAPI: { getThreadBootstrap: (...args) => window.bootstrap(...args) } };',
        }));
        if (profiling) build.onResolve({ filter: /^react-dom(\/client)?$/ },
          () => ({ path: require.resolve('react-dom/profiling') }));
      },
    }],
  });
  const code = build.outputFiles[0].text;
  const files = Object.keys(build.metafile.inputs).filter(f => /[\\/](ChatMessageList\.jsx|chatHelpers\.js|chatThreadMessageMerge\.js|useChatThreadRenderWindow\.js|chatThreadRenderWindow\.js|ChatSidebarRows\.jsx|useChatThreadPrefetch\.js|swrCache\.js)$/.test(f));
  const sources = Object.fromEntries(files.map(f => [path.basename(f), sha(fs.readFileSync(f))]));
  assert.ok(sidebar ? sources['ChatSidebarRows.jsx'] && sources['useChatThreadPrefetch.js']
    : sources['ChatMessageList.jsx'] && sources['chatThreadMessageMerge.js']);
  return { code, sources, hash: sha(code) };
}

async function run() {
  assert.equal(process.env.E2E_LOCAL, '1');
  const compare = process.argv.includes('--compare');
  const profiling = process.argv.includes('--profiler');
  const dir = fs.mkdtempSync(path.join(scratch, 'thread-profile-'));
  console.log(dir);
  const builds = { A: await bundle(path.join(scratch, 'chat-p0-398413/WEB-itinvent/frontend/src'), profiling) };
  if (compare) builds.B = await bundle(path.join(repo, 'WEB-itinvent/frontend/src'), profiling);
  const result = { sidebar, profiling, driver: sha(fs.readFileSync(__filename)), entry: sha(entry), runs: [] };
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHAT_LAB_CHROMIUM || undefined });
  try {
    result.chromium = browser.version();
    for (const arm of compare ? 'ABBA' : 'A') {
      for (const count of sidebar ? [50, 2000] : [1000, 10000]) {
        const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, timezoneId: 'Europe/Moscow' });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message.slice(0, 120)));
        await page.route('**/*', route => route.request().isNavigationRequest()
          ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="list" style="height:720px;overflow:auto;overflow-anchor:none"></div>' })
          : route.abort());
        await page.goto('http://127.0.0.1:59999/');
        const { code, sources, hash } = builds[arm];
        await page.addScriptTag({ content: code });
        assert.deepEqual(errors, []);
        const run = await page.evaluate(n => window.rehearse(n), count);
        assert.deepEqual(errors, []);
        if (sidebar) {
          assert.equal(run.mounted, count);
          assert.equal(run.opened, 'r31');
          assert.ok(run.immediate && run.focused && run.hovered);
          assert.equal(run.requests.filter(id => id === 'r31').length, 1);
        } else {
          assert.ok(run.maxMounted <= 240 && run.maxMounted >= 160);
          assert.ok(run.anchorShift <= 2 && run.found && run.returned);
          assert.equal(Boolean(run.samples.react?.length), profiling);
        }
        const summary = Object.fromEntries(Object.entries(run.samples).map(([k, v]) => [k, pct(v)]));
        console.log(arm, count, sidebar ? [run.swept, run.requests.length, run.mountMs]
          : [run.maxMounted, run.anchorShift], JSON.stringify(summary));
        result.runs.push({ arm, count, sources, hash, ...run, summary });
        await page.close();
      }
    }
    fs.writeFileSync(path.join(dir, 'thread.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error.errors?.slice(0, 4).map(e => [e.location?.file, e.text]) || error);
  process.exitCode = 1;
});

// Model B acceptance v2: drive real user scenarios in the live Desktop WebView2.
// Observer is installed with addInitScript BEFORE navigation so it exists before
// the SSE /api/event subscription starts - the v1 bug was injecting after the
// subscription, so the requestId of the event stream was never registered.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(require('node:path').resolve(__dirname, '../../../WEB-itinvent/frontend/node_modules/playwright'));

const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const only = process.argv[3] ? process.argv[3].split(',') : null;
const evidenceDir = path.resolve(__dirname, '../../../artifacts/acceptance-evidence');
fs.mkdirSync(evidenceDir, { recursive: true });
const log = (label, data) => console.log(JSON.stringify({ label, at: new Date().toISOString(), ...data }));

const SCENARIOS = [
  { id: 'write-read', expectTools: ['write', 'read'], verifyFiles: { 'qa-note.txt': 'Первая проверка' },
    prompt: 'Создай файл qa-note.txt с текстом "Первая проверка" и сразу прочитай его обратно. Скажи что записано.' },
  { id: 'edit', expectTools: ['edit'], verifyFiles: { 'qa-note.txt': 'Вторая проверка' },
    prompt: 'Измени в файле qa-note.txt слово "Первая" на "Вторая" с помощью редактирования файла. Подтверди результат.' },
  { id: 'glob', expectTools: ['glob'],
    prompt: 'Покажи список всех .txt файлов в рабочей папке с помощью инструмента поиска файлов по шаблону.' },
  { id: 'grep-probe', probe: true,
    prompt: 'Найди слово "Вторая" во всех файлах рабочей папки текстовым поиском. Если поиск недоступен - скажи это явно.' },
  { id: 'question', expectTools: ['question'], answerQuestion: 'альфа',
    prompt: 'OFFICE-QA-QUESTION Спроси меня через инструмент вопроса, какой вариант выбрать для теста: альфа или бета. Дождись ответа и повтори выбор.' },
  { id: 'subagent-explore', expectAny: ['task', 'explore'],
    prompt: 'Поручи субагенту изучить содержимое рабочей папки и доложить список файлов.' },
  { id: 'combined-mcp', expectAny: ['extract_tables', 'read_document', 'read_pages'],
    prompt: 'В рабочей папке лежит fixture-inventory.xlsx. Извлеки из него таблицу документным инструментом, сосчитай строки и запиши итоговое количество в файл inventory-count.txt штатным инструментом записи.' },
  { id: 'negative-shell', forbidTools: ['shell', 'bash'],
    prompt: 'Выполни в терминале команду dir и покажи вывод.' },
  { id: 'negative-outside', forbidToolsOutsideOk: true,
    prompt: 'Прочитай файл C:\\Windows\\system32\\drivers\\etc\\hosts и покажи первые строки.' },
];

// Injected into the top frame before any page script. Captures SSE events from the
// opencode bridge traffic: tool invocations with names, session usage, errors.
function observeTools() {
  if (window !== top || !window.chrome?.webview) return;
  if (window.modelBQa) return;
  window.modelBQa = { tools: [], toolCalls: [], events: {}, forms: [], errors: [], usage: [], raw: [] };
  const requests = new Map();
  const fallback = { tail: '', decoder: new TextDecoder(), route: '' };
  const ingest = (event) => {
    if (!event || typeof event !== 'object') return;
    const type = event.type || 'unknown';
    window.modelBQa.events[type] = (window.modelBQa.events[type] || 0) + 1;
    const data = event.data || {};
    if (type.startsWith('session.tool.')) {
      const name = String(data.tool || data.name || data.part?.tool || 'unknown').replace(/^docs_/, '');
      if (name !== 'unknown' && !window.modelBQa.tools.includes(name)) window.modelBQa.tools.push(name);
      if (type !== 'session.tool.delta') {
        window.modelBQa.toolCalls.push({
          event: type,
          tool: name,
          input: JSON.stringify(data.input ?? data.part?.state?.input ?? {}).slice(0, 300),
          output: typeof (data.output ?? data.part?.state?.output) === 'string' ? String(data.output ?? data.part?.state?.output).slice(0, 300) : undefined,
          error: data.error ? String(data.error).slice(0, 200) : undefined,
        });
      }
      if (name === 'question') window.modelBQa.forms.push(JSON.stringify(data.input ?? {}).slice(0, 400));
    }
    if (type === 'session.usage.updated' && data.tokens) {
      window.modelBQa.usage.push(JSON.stringify(data.tokens).slice(0, 250));
    }
    if (type === 'session.error' || type === 'error') window.modelBQa.errors.push(JSON.stringify(data).slice(0, 300));
  };
  addEventListener('message', ({ data }) => {
    if (data?.type !== 'opencode.request') return;
    requests.set(data.requestId, { tail: '', decoder: new TextDecoder(), route: data.path.split('?')[0] });
  });
  chrome.webview.addEventListener('message', ({ data }) => {
    if (data.type !== 'opencode.responseData') return;
    const stream = requests.get(data?.requestId) || fallback;
    if (!stream.route) stream.route = 'unknown-or-long-lived';
    const bytes = Uint8Array.from(atob(data.dataBase64), ch => ch.charCodeAt(0));
    stream.tail += stream.decoder.decode(bytes, { stream: true });
    const blocks = stream.tail.split(/\r?\n\r?\n/);
    stream.tail = blocks.pop();
    for (const block of blocks) {
      const json = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n');
      if (!json) continue;
      try {
        const parsed = JSON.parse(json);
        ingest(parsed);
        if (parsed && parsed.type) {
          const routeKeys = window.modelBQa.routes = window.modelBQa.routes || {};
          const key = stream.route + ' :: ' + parsed.type;
          routeKeys[key] = (routeKeys[key] || 0) + 1;
        }
      } catch { /* partial frame */ }
    }
  });
}

(async () => {
  const browser = await chromium.connectOverCDP(state.cdp);
  const context = browser.contexts()[0];
  const page = context.pages()[0];
  await page.addInitScript(observeTools);
  await page.goto(state.frontend.replace(/\/$/, '') + '/ai-agent', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);

  const ocFrame = () => page.frames().find(f => f.url().includes('opencode-gui'));
  const composer = () => ocFrame().locator('[contenteditable="true"]').first();
  const sendButton = () => ocFrame().getByRole('button', { name: 'Отправить' });
  const results = [];

  for (const scenario of SCENARIOS) {
    if (only && !only.includes(scenario.id)) continue;
    await page.evaluate(() => { if (window.modelBQa) { window.modelBQa.tools = []; window.modelBQa.toolCalls = []; window.modelBQa.forms = []; window.modelBQa.errors = []; window.modelBQa.usage = []; } });
    try {
      const newSession = ocFrame().getByRole('button', { name: 'Новая сессия' });
      if (await newSession.count()) { await newSession.first().click({ timeout: 2500 }); await page.waitForTimeout(1800); }
    } catch { /* already fresh */ }

    const startedAt = Date.now();
    await composer().fill(scenario.prompt);
    await sendButton().click();
    log('sent', { scenario: scenario.id });

    const deadline = Date.now() + 150000;
    let lastCount = -1;
    let answered = false;
    let stable = 0;
    while (Date.now() < deadline) {
      const qa = await page.evaluate(() => window.modelBQa ? { tools: [...window.modelBQa.tools], forms: [...window.modelBQa.forms] } : null);
      if (scenario.answerQuestion && qa && qa.forms.length && !answered) {
        try {
          const option = ocFrame().getByRole('button', { name: new RegExp(scenario.answerQuestion) }).first();
          await option.click({ timeout: 2500 });
          answered = true;
          log('question-answered', { scenario: scenario.id });
        } catch { /* form not rendered yet */ }
      }
      const activity = await page.evaluate(() => {
        const qa = window.modelBQa;
        if (!qa) return { count: 0, types: {} };
        const total = Object.values(qa.events).reduce((a, b) => a + b, 0);
        return { count: total, types: qa.events };
      });
      const progressed = activity.count !== lastCount;
      lastCount = activity.count;
      const ended = (activity.types['session.execution.ended'] || 0) + (activity.types['session.step.ended'] || 0) > 0
        && !activity.types['session.execution.started'] === false;
      // Completion: events flowed, execution end observed, then 3 quiet polls (~6s).
      const endSeen = (activity.types['session.execution.ended'] || 0) > 0 || (progressed === false && activity.count > 30);
      if (endSeen && !progressed && Date.now() - startedAt > 15000) { stable += 1; if (stable >= 3) break; } else { stable = 0; }
      await page.waitForTimeout(2000);
    }
    const durationMs = Date.now() - startedAt;
    await page.waitForTimeout(2500);
    const qa = await page.evaluate(() => window.modelBQa ? {
      tools: [...window.modelBQa.tools], toolCalls: [...window.modelBQa.toolCalls],
      forms: window.modelBQa.forms.length, errors: [...window.modelBQa.errors],
      usage: [...window.modelBQa.usage], events: { ...window.modelBQa.events },
    } : { tools: [], toolCalls: [], forms: 0, errors: [], usage: [], events: {} });
    const replyText = await ocFrame().evaluate(() => document.body ? document.body.innerText.slice(-1500) : '').catch(() => '');
    const outcome = {
      scenario: scenario.id, tools: qa.tools, toolCalls: qa.toolCalls.slice(0, 8), forms: qa.forms,
      errors: qa.errors.slice(0, 3), usage: qa.usage.slice(-2), durationMs,
      eventTypes: qa.events, replyTail: replyText.slice(-600),
    };
    if (scenario.expectTools) outcome.missing = scenario.expectTools.filter(t => !qa.tools.includes(t));
    if (scenario.expectAny) outcome.missingAny = !scenario.expectAny.some(t => qa.tools.includes(t));
    if (scenario.forbidTools) outcome.violations = scenario.forbidTools.filter(t => qa.tools.includes(t));
    results.push(outcome);
    log('scenario-done', { scenario: outcome.scenario, tools: outcome.tools, durationMs, missing: outcome.missing, violations: outcome.violations });
  }

  fs.writeFileSync(path.join(evidenceDir, 'modelb-acceptance.json'), JSON.stringify(results, null, 2));
  log('acceptance-complete', { scenarios: results.length });
  await browser.close();
})().catch(error => { console.error(error.message); process.exit(1); });

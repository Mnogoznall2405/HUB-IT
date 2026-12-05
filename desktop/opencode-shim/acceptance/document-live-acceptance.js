// Live Document Tools V2 acceptance through real Desktop WebView2/OpenCode/DeepSeek.
// Harness-only: observes product SSE bridge traffic, DOM cards, workspace files and host-mediated export.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require(require('node:path').resolve(__dirname, '../../../WEB-itinvent/frontend/node_modules/playwright'));

const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const isLoopback = url => ['127.0.0.1', '127.0.0.2', 'localhost', '[::1]'].includes(new URL(url).hostname);
if (![state.cdp, state.frontend, state.backend].every(isLoopback)) {
  throw new Error('Live document acceptance requires local QA URLs.');
}
const only = process.argv[3] ? process.argv[3].split(',') : null;
const evidencePath = path.resolve(__dirname, '../../../artifacts/acceptance-evidence/document-live-acceptance.json');
fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
const log = (label, data) => console.log(JSON.stringify({ label, at: new Date().toISOString(), ...data }));

const SCENARIOS = [
  { id: 'docx-create-edit', skills: ['hub-corporate-word', 'hub-office-documents'], tools: ['create_docx', 'edit_docx', 'validate_artifact'], artifact: 'qa-live-memo-edited.docx',
    prompt: 'Загрузи skill hub-corporate-word и skill hub-office-documents. Затем строго document tools, без execute/subagent/shell: 1) create_docx создай output/qa-live-memo.docx: короткая служебная записка на русском о проверке документов; 2) inspect_document для него; 3) edit_docx создай output/qa-live-memo-edited.docx, добавив или заменив одну фразу «Проверка завершена»; 4) validate_artifact для output/qa-live-memo-edited.docx. Не выдумывай реквизиты. В конце коротко назови путь.' },
  { id: 'xlsx-create-edit', skills: ['hub-excel-workbooks'], tools: ['create_xlsx', 'edit_xlsx', 'validate_artifact'], artifact: 'qa-live-inventory-edited.xlsx',
    prompt: 'Загрузи skill hub-excel-workbooks. Строго document tools, без execute/subagent/shell: 1) create_xlsx создай output/qa-live-inventory.xlsx с таблицей Ноутбук 2 шт 75000 и Монитор 3 шт 21000, добавь обычную локальную формулу суммы; 2) inspect_document workbook; 3) edit_xlsx создай output/qa-live-inventory-edited.xlsx, изменив количество мониторов на 4; 4) validate_artifact результата. Текст не превращай в числа, внешние ссылки запрещены.' },
  { id: 'pptx-create-edit', skills: ['hub-powerpoint-decks'], tools: ['create_pptx', 'edit_pptx', 'validate_artifact'], artifact: 'qa-live-deck-edited.pptx',
    prompt: 'Загрузи skill hub-powerpoint-decks. Строго document tools, без execute/subagent/shell: 1) create_pptx создай editable output/qa-live-deck.pptx из двух слайдов о тестировании HUB Assistant; 2) inspect_document deck; 3) edit_pptx создай output/qa-live-deck-edited.pptx, изменив подзаголовок или один bullet на «Проверка завершена»; 4) validate_artifact результата.' },
  { id: 'template-fill', skills: ['hub-template-filling', 'hub-corporate-formatting'], tools: ['inspect_template', 'fill_template', 'validate_artifact'], artifact: 'qa-live-order-filled.docx',
    prompt: 'Загрузи skill hub-template-filling и skill hub-corporate-formatting. В workspace лежит template-order.docx. Сначала inspect_template. Затем fill_template в output/qa-live-order-filled.docx: заполни все scalar slots нейтральными тестовыми значениями, повторяющиеся строки Item/Quantity/Amount двумя разными строками про ноутбук и монитор, missingValueBehavior=Empty, rejectUnknownValues=true. Сохраняй форматирование, source не изменяй. После этого validate_artifact результата и кратко сообщи unresolved placeholders, если есть.' },
  { id: 'pdf-create-edit', skills: ['hub-pdf-processing'], tools: ['create_pdf', 'edit_pdf', 'read_pages', 'validate_artifact'], artifact: 'qa-live-report-final.pdf',
    prompt: 'Загрузи skill hub-pdf-processing. Строго document tools, без execute/subagent/shell: 1) create_pdf создай output/qa-live-report.pdf с русским заголовком «Отчёт проверки» и двумя строками текста; 2) edit_pdf создай output/qa-live-report-final.pdf с watermark ЧЕРНОВИК и номерами страниц; 3) read_pages первой страницы результата; 4) validate_artifact output/qa-live-report-final.pdf.' },
  { id: 'eml-create-read', skills: ['hub-business-correspondence'], tools: ['create_eml', 'read_eml', 'validate_artifact'], artifact: 'qa-live-letter.eml',
    prompt: 'Загрузи skill hub-business-correspondence. Строго document tools, без execute/subagent/shell: create_eml создай output/qa-live-letter.eml — деловое русское письмо от sender@example.test к recipient@example.test с темой «Проверка документов», вежливым текстом и просьбой подтвердить получение. Затем read_eml этого файла и validate_artifact. Письмо не отправляется.' },
  { id: 'txt-csv-tsv-convert', skills: ['hub-excel-workbooks'], tools: ['convert_document', 'validate_artifact'], artifacts: ['qa-live-text.docx', 'qa-live-csv.xlsx', 'qa-live-tsv.xlsx', 'qa-live-roundtrip.csv'],
    prompt: 'Загрузи skill hub-excel-workbooks. Строго document tools, без execute/subagent/shell. В workspace лежат fixture-office.txt, fixture-office.csv и fixture-office.tsv. Выполни convert_document: txt-to-docx в output/qa-live-text.docx, csv-to-xlsx в output/qa-live-csv.xlsx, tsv-to-xlsx в output/qa-live-tsv.xlsx, затем xlsx-to-csv из qa-live-csv.xlsx в output/qa-live-roundtrip.csv. Validate каждый итоговый файл. Явно сообщи любые warnings о потерях.' },
  { id: 'document-review', skills: ['hub-document-review'], tools: ['read_pages'],
    prompt: 'Загрузи skill hub-document-review. Прочитай fixture-text.pdf через read_pages и дай краткий review строго по навыку: «Подтверждённые факты», «Что нужно уточнить», «Следующие шаги». Не изменяй файл.' },
];

function observeTools() {
  if (window !== top || !window.chrome?.webview || window.modelBQa) return;
  window.modelBQa = { tools: [], toolCalls: [], events: {}, errors: [], skills: [], mcpStatuses: [], rawEvents: [] };
  const requests = new Map();
  const toolNames = new Map();
  const ingest = (event) => {
    if (!event || typeof event !== 'object') return;
    const type = event.type || 'unknown';
    const data = event.data || {};
    const eventSessionId = data.sessionID || data.sessionId || data.session?.id || data.info?.id || '';
    if (window.modelBQa.rawEvents.length < 120) window.modelBQa.rawEvents.push({ type, eventSessionId, keys: Object.keys(data).slice(0, 12) });
    if (type === 'session.execution.started' && eventSessionId && !window.modelBQa.sessionId) window.modelBQa.sessionId = eventSessionId;
    if (eventSessionId && window.modelBQa.sessionId && eventSessionId !== window.modelBQa.sessionId) return;
    if (eventSessionId && !window.modelBQa.sessionId && type !== 'session.execution.started') return;
    window.modelBQa.events[type] = (window.modelBQa.events[type] || 0) + 1;
    if (type === 'mcp.status.changed') window.modelBQa.mcpStatuses.push(JSON.stringify(data).slice(0, 500));
    if (!type.startsWith('session.tool.')) return;
    const key = data.id ? String(data.id) : '';
    const eventName = String(data.tool || data.name || data.part?.tool || '');
    if (key && eventName) toolNames.set(key, eventName);
    const rawName = eventName || (key ? toolNames.get(key) : '') || 'unknown';
    const name = rawName.replace(/^docs_/, '');
    if (name !== 'unknown' && !window.modelBQa.tools.includes(name)) window.modelBQa.tools.push(name);
    const input = data.input ?? data.part?.state?.input ?? {};
    if (name === 'skill' && input && input.id && !window.modelBQa.skills.includes(input.id)) window.modelBQa.skills.push(input.id);
    if (type !== 'session.tool.input.delta') {
      const output = data.content ?? data.output ?? data.part?.state?.output;
      window.modelBQa.toolCalls.push({ event: type, tool: name, id: key, input: JSON.stringify(input).slice(0, 220), output: output == null ? '' : String(typeof output === 'string' ? output : JSON.stringify(output)).slice(0, 1200), error: data.error ? JSON.stringify(data.error).slice(0, 300) : '' });
    }
    if (type.includes('error') || type === 'session.tool.failed' || data.error) window.modelBQa.errors.push(JSON.stringify({ type, error: data.error || data }).slice(0, 500));
  };
  addEventListener('message', ({ data }) => {
    if (data?.type === 'opencode.request') requests.set(data.requestId, { tail: '', decoder: new TextDecoder() });
  });
  chrome.webview.addEventListener('message', ({ data }) => {
    if (data?.type === 'opencode.responseEnd') requests.delete(data.requestId);
    if (data?.type !== 'opencode.responseData' || !data.requestId) return;
    let stream = requests.get(data.requestId);
    if (!stream) { stream = { tail: '', decoder: new TextDecoder() }; requests.set(data.requestId, stream); }
    stream.tail += stream.decoder.decode(Uint8Array.from(atob(data.dataBase64), ch => ch.charCodeAt(0)), { stream: true });
    const blocks = stream.tail.split(/\r?\n\r?\n/);
    stream.tail = blocks.pop();
    for (const block of blocks) {
      const json = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
      if (!json) continue;
      try { ingest(JSON.parse(json)); } catch { /* partial */ }
    }
  });
}

const projectRoot = () => {
  const root = path.join(state.paths.live, 'opencode-data');
  const profile = fs.readdirSync(root).find(name => name.startsWith('u3.'));
  return path.join(root, profile, 'project');
};
const outputDir = () => path.join(projectRoot(), 'output');
const outputFile = (name) => path.join(outputDir(), name);
const existsInOutput = (name) => fs.existsSync(outputFile(name));
const successful = (qa, tool) => qa.toolCalls.some(call => call.tool === tool && call.event === 'session.tool.success' && !call.error);

function removeQaFiles(directory, prefix = 'qa-live-') {
  if (!fs.existsSync(directory)) return;
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith(prefix)) continue;
    try { fs.unlinkSync(path.join(directory, name)); } catch { /* isolated QA artifact may still be transiently locked */ }
  }
}

function classifyTool(qa, tool) {
  const calls = qa.toolCalls.filter(call => call.tool === tool);
  const ids = [...new Set(calls.map(call => call.id).filter(Boolean))];
  if (!calls.length) return { tool, status: 'not_called', failureStage: 'model_not_selected', toolCallIds: [] };
  const failed = [...calls].reverse().find(call => call.event === 'session.tool.failed' || call.error);
  const succeeded = calls.some(call => call.event === 'session.tool.success' && !call.error);
  if (succeeded) return { tool, status: 'success', failureStage: 'none', toolCallIds: ids };
  if (failed) {
    let parsed = {};
    try { parsed = JSON.parse(failed.error || '{}'); } catch { /* opaque observer payload */ }
    const errorType = parsed.type || 'unknown';
    const failureStage = errorType === 'permission.rejected' ? 'permission_denied'
      : errorType === 'tool.execution' ? 'execution_error'
      : errorType === 'invalid-json' ? 'invalid_arguments'
      : 'observer_or_protocol_error';
    return { tool, status: 'failed', failureStage, errorType, errorMessage: String(parsed.message || failed.error || '').slice(0, 300), toolCallIds: ids };
  }
  return { tool, status: 'incomplete', failureStage: 'timeout_or_cancellation', toolCallIds: ids };
}

async function timelineScrollPositions(frame) {
  const scroller = frame.locator('.scroll-view__viewport').first();
  if (!(await scroller.count())) return [];
  const metrics = await scroller.evaluate(node => ({ top: node.scrollTop, height: node.clientHeight, scrollHeight: node.scrollHeight })).catch(() => null);
  if (!metrics) return [];
  const step = Math.max(240, Math.floor(metrics.height * 0.75));
  const positions = [];
  const bottom = Math.max(0, metrics.scrollHeight - metrics.height);
  for (let position = bottom; position >= 0; position -= step) positions.push(position);
  if (!positions.includes(0)) positions.push(0);
  return positions.slice(0, 24);
}

async function scanDocumentCards(frame, page) {
  const scroller = frame.locator('.scroll-view__viewport').first();
  const positions = await timelineScrollPositions(frame);
  if (!positions.length) return [];
  const original = await scroller.evaluate(node => node.scrollTop).catch(() => null);
  const cards = new Map();
  for (const position of positions) {
    await scroller.evaluate((node, value) => { node.scrollTop = value; }, position).catch(() => undefined);
    await page.waitForTimeout(350);
    const visible = await frame.locator('[data-slot="tool-result-file-card"]').evaluateAll(nodes => nodes.map(node => ({
      label: node.getAttribute('aria-label') || node.innerText.slice(0, 120),
      text: node.innerText.slice(0, 500),
    }))).catch(() => []);
    for (const card of visible) cards.set(card.label + '\n' + card.text, card);
  }
  if (original !== null) await scroller.evaluate((node, value) => { node.scrollTop = value; }, original).catch(() => undefined);
  return [...cards.values()];
}

async function locateDocumentCard(frame, page, name) {
  const scroller = frame.locator('.scroll-view__viewport').first();
  const positions = await timelineScrollPositions(frame);
  for (const position of positions) {
    await scroller.evaluate((node, value) => { node.scrollTop = value; }, position).catch(() => undefined);
    await page.waitForTimeout(350);
    const card = frame.locator('[data-slot="tool-result-file-card"]').filter({ hasText: name }).first();
    if (await card.count()) return card;
  }
  return null;
}

const openCodeFrame = (page) => page.frames().find(f => f.url().includes('opencode-gui'))
  || page.frames().find(f => f !== page.mainFrame());
const liveStateScript = path.resolve(__dirname, 'opencode-live-state.py');
const sessionIdFromUrl = (url) => (url.match(/\/session\/([^/?#]+)/) || [])[1] || '';
function liveSessionState(sessionId) {
  if (!sessionId) return { exists: false, userMessages: 0, tools: [], idle: false, idleOutcome: '', finalText: '' };
  try {
    return JSON.parse(execFileSync('python', [liveStateScript, state.paths.live, sessionId], { encoding: 'utf8', timeout: 5000 }));
  } catch {
    return { exists: false, userMessages: 0, tools: [], idle: false, idleOutcome: '', finalText: '', observerError: 'state_query_failed' };
  }
}

(async () => {
  const browser = await chromium.connectOverCDP(state.cdp);
  const context = browser.contexts()[0];
  const page = context.pages().find(p => p.url().startsWith(state.frontend)) || context.pages()[0];
  await page.addInitScript(observeTools);
  await page.goto(state.frontend.replace(/\/$/, '') + '/ai-agent', { waitUntil: 'domcontentloaded' });
  // A same-URL goto can reuse the current document after manual restore probes;
  // force one reload so the SSE observer init script is guaranteed in every frame.
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
  await page.waitForTimeout(6000);
  let frame = openCodeFrame(page);
  if (!frame) throw new Error('OpenCode frame missing');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await page.evaluate(() => Boolean(window.modelBQa))) break;
    if (attempt === 2) throw new Error('OpenCode SSE observer was not initialized');
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
    await page.waitForTimeout(4000);
    frame = openCodeFrame(page) || frame;
  }
  await frame.locator('[contenteditable="true"]').first().waitFor({ state: 'visible', timeout: 20000 });
  const results = [];
  const writeEvidence = () => fs.writeFileSync(evidencePath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
  const exportDir = path.join(os.homedir(), 'Documents', 'HUB Assistant');

  for (const scenario of SCENARIOS) {
    if (only && !only.includes(scenario.id)) continue;
    try {
      const button = frame.getByRole('button', { name: 'Новая сессия' });
      if (await button.count()) {
        const urlBeforeNewDraft = frame.url();
        await button.first().click({ timeout: 2500 });
        const navigationDeadline = Date.now() + 10000;
        while (Date.now() < navigationDeadline) {
          const composerReady = await frame.locator('[contenteditable="true"]').first().isVisible().catch(() => false);
          if (frame.url() !== urlBeforeNewDraft && composerReady) break;
          await page.waitForTimeout(250);
        }
        await page.waitForTimeout(1000);
      }
    } catch { /* fresh already */ }
    await page.evaluate(() => { if (window.modelBQa) { window.modelBQa.tools = []; window.modelBQa.toolCalls = []; window.modelBQa.events = {}; window.modelBQa.errors = []; window.modelBQa.skills = []; window.modelBQa.mcpStatuses = []; window.modelBQa.rawEvents = []; window.modelBQa.sessionId = ''; } });
    const artifacts = scenario.artifacts || (scenario.artifact ? [scenario.artifact] : []);
    removeQaFiles(outputDir());
    removeQaFiles(exportDir);
    const beforeUrl = frame.url();
    const composer = frame.locator('[contenteditable="true"]').first();
    const promptMarker = scenario.prompt.slice(0, 48);
    const submit = frame.locator('[data-action="composer-submit"]:visible').first();
    const setComposerText = async () => {
      await composer.click({ timeout: 3000 });
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(scenario.prompt);
    };
    const readinessDeadline = Date.now() + 12000;
    for (;;) {
      await setComposerText().catch(() => undefined);
      await page.waitForTimeout(700);
      const composerText = await composer.innerText().catch(() => '');
      const enabled = await submit.isEnabled().catch(() => false);
      if (composerText.includes(promptMarker) && enabled) break;
      if (Date.now() > readinessDeadline) throw new Error(`composer did not become ready for ${scenario.id}`);
    }
    await page.evaluate(() => { const qa = window.modelBQa; if (qa) { qa.sessionId = ''; qa.tools = []; qa.toolCalls = []; qa.events = {}; qa.errors = []; qa.skills = []; qa.mcpStatuses = []; qa.rawEvents = []; } });
    let submitted = false;
    let submittedSessionId = '';
    let submitAttempts = 0;
    for (; submitAttempts < 3 && !submitted; submitAttempts += 1) {
      await page.waitForTimeout(1000);
      await submit.click({ timeout: 3000 }).catch(() => undefined);
      const submitDeadline = Date.now() + (submitAttempts === 0 ? 300000 : 60000);
      let rolledBack = false;
      while (Date.now() < submitDeadline && !submitted && !rolledBack) {
        await page.waitForTimeout(1000);
        const state = await page.evaluate(() => {
          const qa = window.modelBQa;
          return { executionStarted: Boolean(qa?.events?.['session.execution.started']) };
        });
        submittedSessionId = sessionIdFromUrl(frame.url()) || submittedSessionId;
        const persisted = liveSessionState(submittedSessionId);
        submitted = state.executionStarted || persisted.userMessages > 0;
        if (!submitted && frame.url().includes('/new-session')) {
          const composerText = await composer.innerText().catch(() => '');
          const enabled = await submit.isEnabled().catch(() => false);
          rolledBack = composerText.includes(promptMarker) && enabled;
        }
      }
      if (!submitted && !rolledBack) break;
    }
    if (!submitted) {
      throw new Error(`prompt was not accepted by composer for ${scenario.id}`);
    }
    const started = Date.now();
    log('sent', { scenario: scenario.id, submitAttempts });
    const deadline = Date.now() + 180000;
    let last = -1, stable = 0;
    while (Date.now() < deadline) {
      const activity = await page.evaluate(() => {
        const qa = window.modelBQa;
        return qa ? { count: Object.values(qa.events).reduce((a, b) => a + b, 0), types: qa.events } : { count: 0, types: {} };
      });
      const progressed = activity.count !== last;
      last = activity.count;
      const persisted = liveSessionState(submittedSessionId);
      const persistedEnded = persisted.idleOutcome === 'succeeded' || persisted.idleOutcome === 'failed' || persisted.idleOutcome === 'interrupted';
      const endSeen = (activity.types['session.execution.succeeded'] || 0) > 0
        || (activity.types['session.execution.failed'] || 0) > 0
        || (activity.types['session.execution.interrupted'] || 0) > 0
        || (activity.types['session.execution.ended'] || 0) > 0
        || persistedEnded
        || (!progressed && activity.count > 25);
      if (endSeen && !progressed && Date.now() - started > 12000) { stable += 1; if (stable >= 3) break; } else stable = 0;
      await page.waitForTimeout(2000);
    }
    await page.waitForTimeout(2000);
    const qa = await page.evaluate(() => window.modelBQa ? { sessionId: window.modelBQa.sessionId || '', tools: [...window.modelBQa.tools], skills: [...window.modelBQa.skills], toolCalls: [...window.modelBQa.toolCalls], errors: [...window.modelBQa.errors], mcpStatuses: [...window.modelBQa.mcpStatuses], rawEvents: [...window.modelBQa.rawEvents], events: { ...window.modelBQa.events } } : { sessionId: '', tools: [], skills: [], toolCalls: [], errors: [], rawEvents: [], events: {} });
    const persistedFinal = liveSessionState(submittedSessionId);
    if (!qa.sessionId) qa.sessionId = submittedSessionId;
    if (!qa.toolCalls.length && persistedFinal.tools.length) {
      qa.toolCalls = persistedFinal.tools.map(call => ({ event: call.status === 'completed' ? 'session.tool.success' : 'session.tool.failed', tool: call.tool, id: call.id, input: call.input, output: call.output, error: call.error }));
      qa.tools = [...new Set(persistedFinal.tools.map(call => call.tool).filter(Boolean))];
    }
    const cards = await scanDocumentCards(frame, page);
    const fileEvidence = Object.fromEntries(artifacts.map(name => [name, existsInOutput(name)]));
    const cardNames = cards.map(card => card.label);
    const missingCards = artifacts.filter(name => !cardNames.includes(name));
    const unexpectedIntermediateCards = cardNames.filter(name => name.startsWith('qa-live-') && !artifacts.includes(name));
    const outcome = {
      scenario: scenario.id,
      sessionId: qa.sessionId,
      durationMs: Date.now() - started,
      toolResults: (scenario.tools || []).map(tool => classifyTool(qa, tool)),
      submitAttempts,
      skillsLoaded: qa.skills,
      missingSkills: (scenario.skills || []).filter(id => !qa.skills.includes(id)),
      tools: qa.tools,
      missingTools: (scenario.tools || []).filter(tool => !successful(qa, tool)),
      files: fileEvidence,
      cards,
      missingCards,
      unexpectedIntermediateCards,
      missingCards: artifacts.filter(name => !cards.some(card => card.label === name || card.text.includes(name))),
      errors: qa.errors.slice(0, 4),
      mcpStatuses: qa.mcpStatuses.slice(-12),
      toolCalls: qa.toolCalls.slice(0, 80),
      rawEvents: qa.rawEvents.slice(0, 80),
      persisted: { idleOutcome: persistedFinal.idleOutcome, userMessages: persistedFinal.userMessages, finalText: persistedFinal.finalText.slice(-500) },
      frameUrl: frame.url(),
      previousFrameUrl: beforeUrl,
    };

    if (scenario.id === 'docx-create-edit' && existsInOutput(scenario.artifact)) {
      const exported = path.join(exportDir, scenario.artifact);
      // Automatic export is asynchronous. Observe it before removing the copy for
      // the manual-recovery check; deleting first would hide a successful autosave.
      await page.waitForTimeout(8000);
      outcome.autosave = fs.existsSync(exported);
      const card = await locateDocumentCard(frame, page, scenario.artifact);
      outcome.publicationCardLocated = Boolean(card);
      if (card) {
        const save = card.getByRole('button', { name: /Сохранить файл|Save file/ });
        outcome.manualSaveButton = await save.count() > 0;
        if (outcome.autosave) { try { fs.unlinkSync(exported); } catch { /* remove QA copy before manual recovery */ } }
        if (await save.count()) {
          await save.click({ timeout: 3000 });
          await page.waitForTimeout(7000);
          outcome.manualSaveRecovered = fs.existsSync(exported);
          const stem = scenario.artifact.replace(/\.[^.]+$/, '');
          const copiesBefore = fs.existsSync(exportDir) ? fs.readdirSync(exportDir).filter(name => name === scenario.artifact || name.startsWith(stem + ' (')).length : 0;
          await save.click({ timeout: 3000 }).catch(() => undefined);
          await page.waitForTimeout(5000);
          const copiesAfter = fs.existsSync(exportDir) ? fs.readdirSync(exportDir).filter(name => name === scenario.artifact || name.startsWith(stem + ' (')).length : 0;
          outcome.manualSaveRepeatNoDuplicate = copiesAfter === copiesBefore;
          outcome.exportedCopyCount = copiesAfter;
        }
        const reveal = card.getByRole('button', { name: /Показать в папке|Show in folder/ });
        outcome.revealButton = await reveal.count() > 0;
        if (await reveal.count()) {
          await reveal.click({ timeout: 3000 }).catch(() => undefined);
          await page.waitForTimeout(4000);
          outcome.revealError = await card.locator('[data-slot="saved-document-error"]').innerText().catch(() => 'unreadable');
        }
        const open = card.getByRole('button', { name: /Открыть файл|Open file/ });
        outcome.openButton = await open.count() > 0;
        if (await open.count()) {
          await open.click({ timeout: 3000 }).catch(() => undefined);
          await page.waitForTimeout(5000);
          outcome.openError = await card.locator('[data-slot="saved-document-error"]').innerText().catch(() => 'unreadable');
        }
      }
      const beforeReloadCards = cards.length;
      const sessionFrameUrl = frame.url();
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await page.waitForSelector('iframe', { timeout: 15000 }).catch(() => undefined);
      // The portal intentionally starts a new draft after a full reload. Restore
      // the previous OpenCode session through its canonical session URL instead of
      // treating that product routing choice as lost history.
      await page.locator('iframe').first().evaluate((element, url) => { element.src = url; }, sessionFrameUrl).catch(() => undefined);
      await page.waitForTimeout(8000);
      const restoredFrame = openCodeFrame(page);
      outcome.dialogRestore = {
        beforeReloadCards,
        urlAfterReload: restoredFrame ? restoredFrame.url() : 'missing-frame',
        cardsAfterReload: restoredFrame ? (await scanDocumentCards(restoredFrame, page)).filter(card => card.label === scenario.artifact || card.text.includes(scenario.artifact)).length : -1,
      };
      if (restoredFrame) frame = restoredFrame;
      // Return to a fresh draft after the restore probe; a restored session
      // intentionally has no empty composer for the next independent scenario.
      await page.goto(state.frontend.replace(/\/$/, '') + '/ai-agent', { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await page.waitForTimeout(5000);
      frame = openCodeFrame(page) || frame;
    }
    results.push(outcome);
    writeEvidence();
    log('scenario-done', { scenario: scenario.id, tools: outcome.tools, skills: outcome.skillsLoaded, missingTools: outcome.missingTools, missingSkills: outcome.missingSkills, files: outcome.files, cards: cards.length, durationMs: outcome.durationMs });
  }
  writeEvidence();
  log('acceptance-complete', { scenarios: results.length, evidencePath });
  process.exit(results.some(result => result.missingTools.length || result.missingSkills.length || result.missingCards?.length || result.unexpectedIntermediateCards?.length || Object.values(result.files).includes(false)) ? 1 : 0);
})().catch(error => { console.error(error.stack || error.message); process.exit(1); });

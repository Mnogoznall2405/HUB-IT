// Combined stock+MCP acceptance: attach xlsx through the real GUI upload pipeline,
// then ask for table extraction + stock write in one task.
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(require("node:path").resolve(__dirname, "../../../WEB-itinvent/frontend/node_modules/playwright"));
const state = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const log = (label, data) => console.log(JSON.stringify({ label, at: new Date().toISOString(), ...data }));

function observeTools() {
  if (window !== top || !window.chrome?.webview) return;
  if (window.modelBQa) return;
  window.modelBQa = { tools: [], toolCalls: [], events: {}, forms: [], errors: [], usage: [], raw: [] };
  const parseSse = (text) => {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        const obj = JSON.parse(line.slice(5).trim());
        const type = obj.type || obj.event || "";
        if (!type) continue;
        window.modelBQa.events[type] = (window.modelBQa.events[type] || 0) + 1;
        if (type === "session.usage.updated") window.modelBQa.usage.push(JSON.stringify(obj).slice(0, 220));
        if (type.startsWith("session.tool.")) {
          const props = obj.properties || obj;
          const tool = props.tool || props.toolName || props.name || "unknown";
          if ((type === "session.tool.input.started" || type === "session.tool.called") && tool !== "unknown" && !window.modelBQa.tools.includes(tool)) window.modelBQa.tools.push(tool);
          if (type === "session.tool.input.started" && tool !== "unknown" && !window.modelBQa.tools.includes(tool)) window.modelBQa.tools.push(tool);
          window.modelBQa.toolCalls.push({ event: type.replace("session.tool.", ""), tool, input: JSON.stringify(props.input || props.args || {}).slice(0, 160), error: props.error ? JSON.stringify(props.error).slice(0, 200) : "" });
        }
      } catch { /* partial */ }
    }
  };
  try {
    const wv = window.chrome.webview;
    const origPost = wv.postMessage.bind(wv);
    const buffers = new Map();
    wv.postMessage = (msg) => {
      try {
        if (msg && msg.type === "opencode.response" && typeof msg.data === "string") {
          const id = msg.requestId || "x";
          const prev = buffers.get(id) || "";
          parseSse(msg.data.slice(prev.length));
          buffers.set(id, msg.data);
        }
      } catch { /* ignore */ }
      return origPost(msg);
    };
  } catch { /* no bridge */ }
}

(async () => {
  const browser = await chromium.connectOverCDP(state.cdp);
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes("15176")) || ctx.pages()[0];
  await page.addInitScript(observeTools);
  await page.evaluate(observeTools);
  await page.evaluate(() => { if (window.modelBQa) { window.modelBQa.tools = []; window.modelBQa.toolCalls = []; window.modelBQa.usage = []; window.modelBQa.events = {}; } });
  const frame = page.frames().find(f => f.url().includes("opencode-gui"));
  if (!frame) { log("fatal", { reason: "no frame" }); process.exit(1); }

  // fresh session
  try {
    const newSession = frame.getByRole("button", { name: /Новая сессия/ });
    if (await newSession.count()) { await newSession.first().click({ timeout: 2500 }); await page.waitForTimeout(2000); }
  } catch { /* already fresh */ }

  // attach the xlsx through the real upload pipeline
  const fixture = path.resolve(__dirname, "fixtures/fixture-inventory.xlsx");
  const input = frame.locator("input[type=file]").first();
  await input.setInputFiles(fixture);
  log("attached", { fixture: "fixture-inventory.xlsx" });
  await page.waitForTimeout(3000);
  const attachState = await frame.evaluate(() => document.body.innerText.match(/fixture-inventory[^\n]*/)?.[0] || "not-visible");
  log("attach-visible", { state: attachState.slice(0, 100) });

  const composer = frame.locator("div[contenteditable=true]").first();
  await composer.fill("Извлеки таблицу из приложенного fixture-inventory.xlsx документным инструментом, сосчитай строки данных и запиши итоговое количество в файл inventory-count.txt.");
  await frame.getByRole("button", { name: /Отправить/ }).first().click();
  log("sent", {});

  const startedAt = Date.now();
  const deadline = Date.now() + 150000;
  let lastCount = -1, stable = 0;
  while (Date.now() < deadline) {
    const activity = await page.evaluate(() => {
      const qa = window.modelBQa;
      if (!qa) return { count: 0, types: {} };
      return { count: Object.values(qa.events).reduce((a, b) => a + b, 0), types: qa.events };
    });
    const progressed = activity.count !== lastCount;
    lastCount = activity.count;
    const endSeen = (activity.types["session.execution.ended"] || 0) > 0 || (!progressed && activity.count > 30);
    if (endSeen && !progressed && Date.now() - startedAt > 15000) { stable += 1; if (stable >= 3) break; } else stable = 0;
    await page.waitForTimeout(2000);
  }
  await page.waitForTimeout(2000);
  const qa = await page.evaluate(() => window.modelBQa ? {
    tools: [...window.modelBQa.tools], toolCalls: window.modelBQa.toolCalls.slice(0, 14),
    usage: window.modelBQa.usage.slice(-2), events: { ...window.modelBQa.events },
  } : null);
  const replyText = await frame.evaluate(() => document.body ? document.body.innerText.slice(-1200) : "");
  const outcome = { scenario: "combined-attach", ...(qa || {}), replyTail: replyText.slice(-700), durationMs: Date.now() - startedAt };
  fs.writeFileSync(require("node:path").resolve(__dirname, "../../../artifacts/acceptance-evidence/combined-attach.json"), JSON.stringify(outcome, null, 1));
  log("done", { tools: outcome.tools, durationMs: outcome.durationMs });
  process.exit(0);
})().catch(e => { log("fatal", { error: String(e) }); process.exit(1); });

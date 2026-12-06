// Cancellation test: start a long generation, cancel it mid-flight, verify halt.
const fs = require("node:fs");
const { chromium } = require(require("node:path").resolve(__dirname, "../../../WEB-itinvent/frontend/node_modules/playwright"));

const state = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const log = (label, data) => console.log(JSON.stringify({ label, at: new Date().toISOString(), ...data }));

function observe() {
  if (window !== top || !window.chrome?.webview) return;
  if (window.cancelQa) return;
  window.cancelQa = { events: {}, usage: [] };
  const fallback = { tail: "", decoder: new TextDecoder() };
  const parseSse = (text) => {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        const obj = JSON.parse(line.slice(5).trim());
        const type = obj.type || obj.event || "";
        if (type) window.cancelQa.events[type] = (window.cancelQa.events[type] || 0) + 1;
        if (type === "session.usage.updated") window.cancelQa.usage.push(JSON.stringify(obj).slice(0, 200));
      } catch { /* partial */ }
    }
  };
  const hookStream = (body, key) => {
    if (!body || typeof body.getReader !== "function") return;
    const reader = body.getReader();
    const state2 = { tail: "", decoder: new TextDecoder() };
    (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        state2.tail += state2.decoder.decode(value, { stream: true });
        if (state2.tail.length > 300000) state2.tail = state2.tail.slice(-200000);
        const cut = state2.tail.lastIndexOf("\n\n");
        if (cut > 0) { parseSse(state2.tail.slice(0, cut)); state2.tail = state2.tail.slice(cut); }
      }
    })().catch(() => {});
  };
  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const res = await origFetch(...args);
    try { if (res.body) hookStream(res.body, String(args[0])); } catch { /* opaque */ }
    return res;
  };
  // bridge postMessage streaming
  try {
    const wv = window.chrome.webview;
    const origPost = wv.postMessage.bind(wv);
    const buffers = new Map();
    wv.postMessage = (msg) => {
      try {
        if (msg && msg.type === "opencode.response" && msg.data) {
          const id = msg.requestId || "x";
          const prev = buffers.get(id) || "";
          const text = typeof msg.data === "string" ? msg.data : "";
          parseSse(text.slice(prev.length));
          buffers.set(id, text);
        }
      } catch { /* ignore */ }
      return origPost(msg);
    };
  } catch { /* no bridge */ }
}

(async () => {
  const browser = await chromium.connectOverCDP(state.cdp);
  const ctx = browser.contexts()[0];
  const pages = ctx.pages();
  const page = pages.find(p => p.url().includes("15176")) || pages[0];
  await page.addInitScript(observe);
  await page.evaluate(observe);
  await page.evaluate(() => { if (!window.cancelQa) window.cancelQa = { events: {}, usage: [] }; });
  const ocFrame = () => page.frames().find(f => f.url().includes("opencode-gui"));
  const deadline0 = Date.now() + 30000;
  while (!ocFrame() && Date.now() < deadline0) await page.waitForTimeout(500);
  const frame = ocFrame();
  if (!frame) { log("fatal", { reason: "no opencode frame" }); process.exit(1); }

  // fresh session
  try {
    const newSession = frame.getByRole("button", { name: /Новая сессия/ });
    if (await newSession.count()) { await newSession.first().click({ timeout: 2500 }); await page.waitForTimeout(1800); }
  } catch { /* fresh */ }

  const composer = frame.locator("div[contenteditable=true]").first();
  await composer.fill("Напиши очень длинное подробное эссе про историю персональных компьютеров, минимум 3000 слов, без остановки.");
  const sendBtn = frame.getByRole("button", { name: /Отправить/ }).first();
  await sendBtn.click();
  log("sent", {});
  // wait for generation to start (tokens flowing)
  await page.waitForTimeout(6000);
  const before = await page.evaluate(() => ({ ...window.cancelQa.events }));
  log("generating", { events: before });
  // find and click stop/cancel: the send button morphs into a stop control during generation
  const stopCandidates = [
    frame.getByRole("button", { name: /Остановить|Стоп|Stop|Cancel|Отмена/i }).first(),
    frame.locator("button[aria-label*=stop i], button[aria-label*=отмен i], button[aria-label*=останов i]").first(),
  ];
  let clicked = false;
  for (const c of stopCandidates) {
    try { await c.click({ timeout: 2000 }); clicked = true; break; } catch { /* try next */ }
  }
  if (!clicked) {
    // try Escape key on composer
    try { await composer.press("Escape"); clicked = true; log("cancel-via", { how: "escape" }); } catch { /* noop */ }
  } else {
    log("cancel-via", { how: "button" });
  }
  const atCancel = Date.now();
  const usageAtCancel = await page.evaluate(() => window.cancelQa.usage.length);
  const eventsAtCancel = await page.evaluate(() => Object.values(window.cancelQa.events).reduce((a, b) => a + b, 0));
  log("cancel-issued", { clicked, usageEvents: usageAtCancel, totalEvents: eventsAtCancel });
  // observe 12s: count further token/usage events
  await page.waitForTimeout(12000);
  const usageAfter = await page.evaluate(() => window.cancelQa.usage.length);
  const eventsAfter = await page.evaluate(() => Object.values(window.cancelQa.events).reduce((a, b) => a + b, 0));
  const haltMs = usageAfter === usageAtCancel ? 0 : -1;
  log("post-cancel-window", {
    usageDelta: usageAfter - usageAtCancel,
    eventsDelta: eventsAfter - eventsAtCancel,
    halted: usageAfter - usageAtCancel <= 2,
  });
  // check UI returned to idle: send button enabled again
  let idle = false;
  try { idle = await frame.getByRole("button", { name: /Отправить/ }).first().isEnabled({ timeout: 2000 }); } catch { /* unknown */ }
  log("result", { uiIdle: idle, cancelWorked: clicked && (usageAfter - usageAtCancel <= 2) });
  fs.writeFileSync(require("node:path").resolve(__dirname, "../../../artifacts/acceptance-evidence/cancellation.json"), JSON.stringify({
    clicked, usageDelta: usageAfter - usageAtCancel, eventsDelta: eventsAfter - eventsAtCancel, uiIdle: idle,
  }, null, 1));
  process.exit(0);
})().catch(e => { log("fatal", { error: String(e) }); process.exit(1); });

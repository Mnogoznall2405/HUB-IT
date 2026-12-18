import { createStand } from './web_driver.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../screenshots/after/web-parity/WEB-11');
fs.mkdirSync(OUT, { recursive: true });
const stand = await createStand({ width: 1280, height: 720, scheme: 'dark', outDir: OUT });
await stand.login();
await stand.openChat(null);
await stand.page.waitForTimeout(1500);
await stand.shot('web-dark-sidebar.png');
const texts = await stand.page.evaluate(() => {
  const sb = document.querySelector('[data-testid="chat-sidebar-list-scroll"]');
  return sb ? sb.innerText.slice(0, 1500) : 'NO SIDEBAR';
});
console.log(texts);
const tabs = await stand.page.evaluate(() => [...document.querySelectorAll('button,[role="tab"]')].map(b => b.textContent.trim()).filter(t => t && t.length < 30).slice(0, 40));
console.log(JSON.stringify(tabs));
await stand.close();

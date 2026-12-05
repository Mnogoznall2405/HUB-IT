const { chromium } = require(require('node:path').resolve(__dirname, '../../../WEB-itinvent/frontend/node_modules/playwright'));
(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:19246');
  const page = browser.contexts()[0].pages()[0];
  const frame = page.frames().find(f => f.url().includes('opencode-gui'));
  if (!frame) { console.log('no oc frame'); process.exit(1); }
  console.log('frame url:', frame.url().slice(0, 90));
  const text = await frame.evaluate(() => document.body ? document.body.innerText.slice(0, 900) : 'empty');
  console.log('visible:', JSON.stringify(text));
  await browser.close();
})().catch(e => { console.error(e.message); process.exit(1); });

module.exports = async function openLocalAssistant(page) {
  // The mode chooser is gone: the legacy local surface is a direct compatibility deep
  // link. Loopback QA origins only — this helper must never drive a production session.
  const current = new URL(page.url(), 'http://localhost');
  if (!/^https?:$/.test(current.protocol) || !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(current.hostname)) {
    throw new Error('openLocalAssistant is only available against loopback QA origins');
  }
  // A document reload would reset the startup observer and the cycle counters mid-run,
  // so the QA navigation rides the SPA router like a real in-app transition.
  await page.waitForURL((url) => url.pathname === '/ai-agent' && url.origin === current.origin);
  await page.evaluate(() => {
    history.pushState({ ...history.state, key: 'qa-local' }, '', '/ai-agent?mode=local');
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  });
  await page.locator('iframe[title="HUB Assistant"], [data-testid="assistant-startup"]').first().waitFor({ state: 'visible', timeout: 20000 });
};

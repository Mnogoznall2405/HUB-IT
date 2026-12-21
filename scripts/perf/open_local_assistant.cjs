module.exports = async function openLocalAssistant(page) {
  const local = page.getByRole('button', { name: 'Локальные инструменты', exact: true });
  await local.or(page.locator('iframe[title="HUB Assistant"], [data-testid="assistant-startup"]')).first().waitFor({state:'visible',timeout:20000});
  if (await local.isVisible()) await local.click();
};

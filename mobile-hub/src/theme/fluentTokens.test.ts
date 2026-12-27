import { getFluentTokens } from './fluentTokens';
import { workspaceTokens } from './workspaceTokens';

const luminance = (hex: string): number => {
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
};

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
};

describe.each([['Fluent', getFluentTokens], ['Workspace', workspaceTokens]] as const)('%s token contrast', (_, palette) => {
  for (const scheme of ['light', 'dark'] as const) {
    const tokens = palette(scheme);
    for (const fg of ['textPrimary', 'textSecondary', 'textTertiary', 'accentText'] as const) {
      for (const bg of ['pageBg', 'panelSolid', 'panelInset'] as const) {
        it(`${scheme} ${fg} on ${bg} reaches 4.5`, () => {
          expect(contrast(tokens[fg], tokens[bg])).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
    it(`${scheme} error on errorSoft reaches 4.5`, () => {
      expect(contrast(tokens.error, tokens.errorSoft)).toBeGreaterThanOrEqual(4.5);
    });
    it(`${scheme} warning on warningSoft reaches 4.5`, () => {
      expect(contrast(tokens.warning, tokens.warningSoft)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('keeps light accentText identical to the legacy primary foreground', () => {
    const light = palette('light');
    expect(light.accentText).toBe(light.primary);
  });
});

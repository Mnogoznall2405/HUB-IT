import { render } from '@testing-library/react-native';
import { StyleSheet, Text } from 'react-native';
import { FluentThemeContext, getFluentTokens } from './fluentTokens';
import { createChatTokens, useChatTokens } from './chatTokens';

const luminance = (hex: string): number => {
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
};

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
};

function ChatThemeProbe() {
  const tokens = useChatTokens();
  return (
    <Text
      testID="chat-theme-probe"
      style={{ color: tokens.textPrimary, backgroundColor: tokens.panelBg }}
    >
      Chat
    </Text>
  );
}

describe('native Chat theme', () => {
  it('provides distinct accessible surfaces for light and dark schemes', () => {
    const light = createChatTokens('light');
    const dark = createChatTokens('dark');

    expect(light.panelBg).toBe('#ffffff');
    expect(light.textPrimary).toBe('#111b21');
    expect(light.threadBg).toBe('#c5d7c9');
    expect(light.datePillBg).toBe('rgba(53,76,66,0.60)');
    expect(dark.panelBg).toBe('#121a24');
    expect(dark.textPrimary).toBe('#f2f5f7');
    expect(dark.threadBg).toBe('#0a111a');
    expect(dark.datePillBg).toBe('rgba(18,26,36,0.85)');
    expect(dark.warningBg).not.toBe(light.warningBg);
    expect(luminance(dark.threadBg)).toBeLessThan(luminance(dark.bubbleOtherBg));
    expect(contrast(dark.textSecondary, dark.sidebarBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.bubbleOwnMetaText, dark.bubbleOwnBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.bubbleOtherMetaText, dark.bubbleOtherBg)).toBeGreaterThanOrEqual(4.5);
  });

  for (const scheme of ['light', 'dark'] as const) {
    const tokens = createChatTokens(scheme);
    tokens.senderNamePalette.forEach((color) => {
      it(`${scheme} sender name ${color} reaches 4.5 on the incoming bubble`, () => {
        expect(contrast(color, tokens.bubbleOtherBg)).toBeGreaterThanOrEqual(4.5);
      });
    });
  }

  it('updates Chat consumers when the selected application theme changes', async () => {
    const view = await render(
      <FluentThemeContext.Provider value={getFluentTokens('light')}>
        <ChatThemeProbe />
      </FluentThemeContext.Provider>,
    );

    expect(StyleSheet.flatten(view.getByTestId('chat-theme-probe').props.style)).toMatchObject({
      color: '#111b21',
      backgroundColor: '#ffffff',
    });

    await view.rerender(
      <FluentThemeContext.Provider value={getFluentTokens('dark')}>
        <ChatThemeProbe />
      </FluentThemeContext.Provider>,
    );

    expect(StyleSheet.flatten(view.getByTestId('chat-theme-probe').props.style)).toMatchObject({
      color: '#f2f5f7',
      backgroundColor: '#121a24',
    });
  });
});

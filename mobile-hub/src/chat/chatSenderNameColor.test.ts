import { chatSenderNameColor } from './chatSenderNameColor';

const palette = ['#111111', '#222222', '#333333', '#444444', '#555555', '#666666'];

describe('chatSenderNameColor', () => {
  it('is stable for the same sender id and always returns a palette entry', () => {
    const first = chatSenderNameColor(42, palette);

    expect(first).toBe(chatSenderNameColor(42, palette));
    expect(palette).toContain(first);
  });

  it('spreads consecutive sender ids across the palette instead of clustering', () => {
    const colors = [1, 2, 3, 4, 5, 6].map((id) => chatSenderNameColor(id, palette));

    expect(new Set(colors).size).toBe(palette.length);
  });

  it('accepts the display-name fallback key independently from numeric ids', () => {
    const byName = chatSenderNameColor('Мария Иванова', palette);

    expect(byName).toBe(chatSenderNameColor('Мария Иванова', palette));
    expect(palette).toContain(byName);
  });

  it('returns no palette colour when there is no sender key', () => {
    expect(chatSenderNameColor(null, palette)).toBeNull();
    expect(chatSenderNameColor(undefined, palette)).toBeNull();
    expect(chatSenderNameColor('', palette)).toBeNull();
    expect(chatSenderNameColor(Number.NaN, palette)).toBeNull();
    expect(chatSenderNameColor(42, [])).toBeNull();
  });
});

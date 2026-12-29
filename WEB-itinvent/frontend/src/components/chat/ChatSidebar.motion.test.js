import { describe, expect, it } from 'vitest';

import { getChatFolderPanelMotionProps } from './ChatSidebar';

describe('ChatSidebar motion helpers', () => {
  it('keeps the list stationary on a tab click and interactive during entry', () => {
    const panel = getChatFolderPanelMotionProps(false);
    expect(panel.initial.x).toBe(panel.animate.x);
    expect(panel.initial.y).toBe(panel.animate.y);
    expect(panel.initial.opacity).toBeGreaterThan(0);
    expect(panel.exit).toBeUndefined();
  });

  it('disables motion for both tab clicks and swipes with reduced motion', () => {
    for (const direction of [-1, 0, 1]) {
      const panel = getChatFolderPanelMotionProps(true, direction);
      expect(panel.initial).toBe(false);
      expect(panel.transition.duration).toBe(0);
    }
  });

  it('mirrors swipes without displacing the final panel', () => {
    const left = getChatFolderPanelMotionProps(false, 1);
    const right = getChatFolderPanelMotionProps(false, -1);
    expect(left.initial.x).toBeLessThan(0);
    expect(left.initial.x).toBe(-right.initial.x);
    expect(left.animate.x).toBe(0);
    expect(right.animate).toEqual(left.animate);
  });
});

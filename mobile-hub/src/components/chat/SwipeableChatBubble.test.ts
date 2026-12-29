import {
  shouldStartReplySwipe,
  shouldTriggerReply,
} from './SwipeableChatBubble';

describe('swipe to reply thresholds', () => {
  it('starts only for a deliberate horizontal left swipe', () => {
    expect(shouldStartReplySwipe(-18, 2)).toBe(true);
    expect(shouldStartReplySwipe(-4, 0)).toBe(false);
    expect(shouldStartReplySwipe(-18, 16)).toBe(false);
    expect(shouldStartReplySwipe(30, 1)).toBe(false);
  });

  it('triggers reply at the stable threshold', () => {
    expect(shouldTriggerReply(-43)).toBe(false);
    expect(shouldTriggerReply(-44)).toBe(true);
    expect(shouldTriggerReply(50)).toBe(false);
  });
});

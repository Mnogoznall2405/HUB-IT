import { act, render } from '@testing-library/react-native';
import { lockChatVoiceSurface, unlockChatVoiceSurface } from '../../chat/chatVoice';
import {
  applySwipeResistance,
  fireSwipe,
  SwipeableChatBubble,
} from './SwipeableChatBubble';

let mockReducedMotion = false;
let mockPan: { handlers: Record<string, (...args: unknown[]) => void> };
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ gesture, children }: { gesture: typeof mockPan; children: React.ReactNode }) => {
    mockPan = gesture;
    return children;
  },
}));
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReducedMotion }));
const message = { id: 'message-1', conversation_id: 'c1', sender_user_id: 1, body_text: 'Swipe me' };
beforeEach(() => { mockReducedMotion = false; });

it.each([true, false])('leaves diagonal scrolling alone and accepts only an allowed horizontal swipe (reduceMotion=%s)', async (reduceMotion) => {
  mockReducedMotion = reduceMotion;
  await render(<SwipeableChatBubble isOwn={false} message={message} onSwipeReply={() => {}} />);
  const drag = (absoluteX: number, absoluteY: number) => {
    const manager = { fail: jest.fn(), activate: jest.fn() };
    mockPan.handlers.onTouchesDown({ allTouches: [{ absoluteX: 100, absoluteY: 100 }] }, manager);
    mockPan.handlers.onTouchesMove({ changedTouches: [{ absoluteX, absoluteY }] }, manager);
    return manager;
  };
  expect(drag(90, 113).fail).toHaveBeenCalled();
  expect(drag(120, 101).fail).toHaveBeenCalled();
  expect(drag(80, 101).activate).toHaveBeenCalled();
});

it('does not reply or forward when Android cancels a swipe after the threshold', async () => {
  const reply = jest.fn();
  await render(<SwipeableChatBubble isOwn={false} message={message} onSwipeReply={reply} />);
  await act(async () => {
    mockPan.handlers.onEnd({ translationX: 56 }, false);
    mockPan.handlers.onEnd({ translationX: -50 }, false);
  });
  expect(reply).not.toHaveBeenCalled();
  await act(async () => { mockPan.handlers.onEnd({ translationX: 56 }, true); });
  expect(reply).not.toHaveBeenCalled();
  await act(async () => { mockPan.handlers.onEnd({ translationX: -56 }, true); });
  expect(reply).toHaveBeenCalledTimes(1);
});

it('applies rubber-band resistance past the offset cap', () => {
  const min = -60;
  const max = 60;
  expect(applySwipeResistance(30, min, max)).toBe(30);
  expect(applySwipeResistance(80, min, max)).toBeGreaterThan(60);
  expect(applySwipeResistance(80, min, max)).toBeLessThanOrEqual(74);
  expect(applySwipeResistance(-200, min, max)).toBeGreaterThanOrEqual(min - 14);
});

it('does not fire while the voice surface is locked', async () => {
  const reply = jest.fn();
  lockChatVoiceSurface();
  try {
    fireSwipe(reply);
  } finally {
    unlockChatVoiceSurface();
  }
  expect(reply).not.toHaveBeenCalled();
  fireSwipe(reply);
  expect(reply).toHaveBeenCalledTimes(1);
});

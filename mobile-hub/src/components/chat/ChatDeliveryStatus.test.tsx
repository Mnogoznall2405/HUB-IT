import { render } from '@testing-library/react-native';
import { AccessibilityInfo, Animated } from 'react-native';
import { ChatDeliveryStatus } from './ChatDeliveryStatus';

afterEach(() => { jest.restoreAllMocks(); });

it('opens history without animating old receipts and animates only the new read receipt', async () => {
  const reads = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
  const listeners = jest.spyOn(AccessibilityInfo, 'addEventListener');
  const timing = jest.spyOn(Animated, 'timing');
  const history = (page: number, read = false) => (
    <>
      {Array.from({ length: 40 }, (_, i) => (
        <ChatDeliveryStatus key={page * 40 + i} color="#fff" status={read && !i ? 'read' : 'sent'} />
      ))}
    </>
  );
  const view = await render(history(0));
  for (let page = 1; page < 5; page++) await view.rerender(history(page));
  expect(view.getAllByLabelText('Отправлено')).toHaveLength(40);
  // Each replacement here unmounts every subscriber, including the last one.
  expect(reads).toHaveBeenCalledTimes(5);
  expect(listeners.mock.calls.filter(([name]) => String(name) === 'reduceMotionChanged')).toHaveLength(5);
  expect(timing).not.toHaveBeenCalled();
  await view.rerender(history(4, true));
  expect(view.getAllByLabelText('Прочитано')).toHaveLength(1);
  expect(timing).toHaveBeenCalledTimes(1);
});

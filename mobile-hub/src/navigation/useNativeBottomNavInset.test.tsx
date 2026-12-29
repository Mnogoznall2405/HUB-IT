import { act, render } from '@testing-library/react-native';
import { Dimensions, Text } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useNativeBottomNavInset } from './useNativeBottomNavInset';
const initial = Dimensions.get('window');
const normal = { ...initial, width: 360, height: 800, fontScale: 1 };
beforeEach(() => { Dimensions.set({ window: normal }); });
afterEach(async () => { await act(async () => { Dimensions.set({ window: initial }); }); });

it('keeps content clearance stable across keyboard frames but follows system font scaling', async () => {
  let renders = 0;
  function List() {
    renders++;
    return <Text>{useNativeBottomNavInset()}</Text>;
  }
  const view = await render(<List />);
  renders = 0;
  for (const height of [720, 600, 480, 600, 720, 800]) {
    await act(async () => { Dimensions.set({ window: { ...normal, height } }); });
  }
  const keyboardRenders = renders;
  await act(async () => { Dimensions.set({ window: { ...normal, fontScale: 2 } }); });
  expect(view.getByText('119')).toBeTruthy();
  expect(keyboardRenders).toBe(0);
});

function Probe({ hidden = false }: { hidden?: boolean }) {
  return <Text>{useNativeBottomNavInset(hidden)}</Text>;
}

it('updates content clearance when the current system inset changes', async () => {
  const wrap = (bottom: number, hidden = false) => (
    <SafeAreaInsetsContext.Provider value={{ top: 0, left: 0, right: 0, bottom }}>
      <Probe hidden={hidden} />
    </SafeAreaInsetsContext.Provider>
  );
  const view = await render(wrap(0));
  expect(view.getByText('73')).toBeTruthy();
  await view.rerender(wrap(34));
  expect(view.getByText('98')).toBeTruthy();
  await act(async () => { Dimensions.set({ window: { ...normal, fontScale: 2 } }); });
  expect(view.getByText('144')).toBeTruthy();
  await view.rerender(wrap(34, true));
  expect(view.getByText('0')).toBeTruthy();
});

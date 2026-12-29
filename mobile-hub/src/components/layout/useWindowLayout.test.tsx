import { act, render } from '@testing-library/react-native';
import { Dimensions, Text } from 'react-native';
import { useWindowFontScale, useWindowLayout } from './useWindowLayout';

const initial = Dimensions.get('window');
const normal = { ...initial, width: 360, height: 800, fontScale: 1 };
beforeEach(() => { Dimensions.set({ window: normal }); });
afterEach(async () => {
  jest.restoreAllMocks();
  await act(async () => { Dimensions.set({ window: initial }); });
});

function Row({ includeHeight = false }: { includeHeight?: boolean }) {
  const { width, height, fontScale } = useWindowLayout(includeHeight);
  return <Text>{[width, height ?? '-', fontScale].join('/')}</Text>;
}

function Toolbar() {
  return <Text>{'Шрифт ' + useWindowFontScale()}</Text>;
}

it('skips per-row width checks during keyboard frames but follows rotation and font changes', async () => {
  const view = await render(<>
    <Toolbar />
    {Array.from({ length: 40 }, (_, i) => <Row key={i} />)}
  </>);
  const get = jest.spyOn(Dimensions, 'get');
  for (const height of [720, 600, 480, 600, 720, 800]) {
    await act(async () => { Dimensions.set({ window: { ...normal, height } }); });
  }
  const reads = get.mock.calls.filter(([key]) => key === 'window').length;
  await act(async () => { Dimensions.set({ window: { ...normal, width: 800, height: 360 } }); });
  expect(view.getAllByText('800/-/1')).toHaveLength(40);
  await act(async () => { Dimensions.set({ window: { ...normal, fontScale: 1.5 } }); });
  expect(view.getAllByText('360/-/1.5')).toHaveLength(40);
  expect(view.getByText('Шрифт 1.5')).toBeTruthy();
  expect(reads).toBeLessThanOrEqual(6);
});

it('tracks available height for media even after switching from a text-only row', async () => {
  const view = await render(<Row />);
  await act(async () => { Dimensions.set({ window: { ...normal, height: 500 } }); });
  await view.rerender(<Row includeHeight />);
  expect(view.getByText('360/500/1')).toBeTruthy();
  await act(async () => { Dimensions.set({ window: normal }); });
  expect(view.getByText('360/800/1')).toBeTruthy();
  await view.rerender(<Row />);
  expect(view.getByText('360/-/1')).toBeTruthy();
});

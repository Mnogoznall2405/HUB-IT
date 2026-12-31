import { act, fireEvent, render } from '@testing-library/react-native';
import { Dimensions, Platform, StyleSheet } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { NativeFilterSheet } from './NativeFilterSheet';
import { NativeTabPicker } from './NativeTabPicker';
import { getFluentTokens } from '../../theme/fluentTokens';
import { NativeSearchRow } from './NativeSearchRow';
import { NativeSegmentedControl } from './NativeFilterControls';

const tokens = getFluentTokens('light');
let mockReduced = false;
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));
const originalWindow = Dimensions.get('window');
beforeEach(() => { Dimensions.set({ window: { ...originalWindow, width: 320, height: 640, fontScale: 1 } }); });
afterEach(() => { Dimensions.set({ window: originalWindow }); });

it('defers Android filter and picker rows until opened, then selects the current options', async () => {
  const os = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => 'android' });
  try {
    const select = jest.fn();
    let reads = 0;
    const options = Array.from({ length: 30 }, (_, i) => ({
      value: String(i),
      get label() { if (i !== 0) reads++; return `Пункт ${i}`; },
    }));
    const content = (visible: boolean) => <>
      <NativeTabPicker options={options} selected="0" onSelect={select} tokens={tokens} testIDPrefix="picker" />
      <NativeFilterSheet visible={visible} title="Отбор" tokens={tokens} onClose={jest.fn()}
        sections={[{ kind: 'options', key: 'office', title: 'Офис', selected: '0', options, onSelect: select }]} />
    </>;
    const view = await render(content(false));
    const hiddenReads = reads;
    await fireEvent.press(view.getByTestId('picker-current'));
    await fireEvent.press(view.getByTestId('picker-21'));
    expect(select).toHaveBeenLastCalledWith('21');
    await view.rerender(content(true));
    await fireEvent.press(view.getByText('Пункт 24'));
    expect(select).toHaveBeenLastCalledWith('24');
    expect(hiddenReads).toBe(0);
  } finally {
    Object.defineProperty(Platform, 'OS', os);
  }
});

it('interrupts selection feedback on quick switches and keeps taps available with reduced motion', async () => {
  const select = jest.fn();
  const stop = jest.spyOn(Reanimated, 'cancelAnimation');
  const timing = jest.spyOn(Reanimated, 'withTiming');
  const control = (selected: string) => <NativeSegmentedControl options={[
    { value: 'files', label: 'Файлы' }, { value: 'links', label: 'Ссылки' }, { value: 'blocked', label: 'Закрыто' },
  ]} selected={selected} onSelect={select} disabledValues={['blocked']} tokens={tokens} testIDPrefix="items" />;
  try {
    const view = await render(control('files'));
    expect(timing).not.toHaveBeenCalled();
    await fireEvent.press(view.getByTestId('items-links'));
    expect(select).toHaveBeenLastCalledWith('links');
    await view.rerender(control('links'));
    await view.rerender(control('files'));
    expect(stop).toHaveBeenCalledTimes(1);
    mockReduced = true;
    await view.rerender(control('files'));
    expect(stop).toHaveBeenCalledTimes(2);
    await fireEvent.press(view.getByTestId('items-blocked'));
    expect(select).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByTestId('items-links'));
    expect(select).toHaveBeenCalledTimes(2);
    await view.rerender(control('links'));
    expect(view.getByTestId('items-links').props.accessibilityState.selected).toBe(true);
    expect(timing).toHaveBeenCalledTimes(2);
  } finally { mockReduced = false; timing.mockRestore(); stop.mockRestore(); }
});

it('keeps task scopes readable and selectable after the container becomes narrower', async () => {
  const select = jest.fn();
  const view = await render(<NativeSegmentedControl options={[
    { value: 'assignee', label: 'Исполняю' }, { value: 'creator', label: 'Созданные' },
  ]} selected="assignee" onSelect={select} tokens={tokens} testIDPrefix="scope" />);
  await fireEvent(view.getByTestId('scope-group'), 'layout', { nativeEvent: { layout: { width: 296 } } });
  expect(StyleSheet.flatten(view.getByTestId('scope-group').props.style).width).toBe('100%');
  expect(StyleSheet.flatten(view.getByTestId('scope-creator').props.style).flexBasis).toBeCloseTo(142);
  await fireEvent(view.getByTestId('scope-group'), 'layout', { nativeEvent: { layout: { width: 200 } } });
  expect(StyleSheet.flatten(view.getByTestId('scope-creator').props.style).flexBasis).toBe(192);
  expect(view.getByText('Созданные').props.numberOfLines).toBeUndefined();
  expect(view.getByText('Созданные').props.adjustsFontSizeToFit).toBeUndefined();
  await fireEvent.press(view.getByTestId('scope-creator'));
  expect(select).toHaveBeenCalledWith('creator');
  expect(view.getByTestId('scope-assignee').props.accessibilityState.selected).toBe(true);
});

it('uses a balanced grid for long statistics choices and respects a 200 percent font', async () => {
  const options = ['Чистка ПК', 'МФУ', 'Батареи', 'Комплектующие'].map((label) => ({ value: label, label }));
  const view = await render(<NativeSegmentedControl options={options} selected="МФУ" onSelect={() => {}} tokens={tokens} testIDPrefix="stats" />);
  await fireEvent(view.getByTestId('stats-group'), 'layout', { nativeEvent: { layout: { width: 388 } } });
  expect(StyleSheet.flatten(view.getByTestId('stats-МФУ').props.style).flexBasis).toBeCloseTo(188);
  await act(async () => { Dimensions.set({ window: { ...originalWindow, width: 412, fontScale: 2 } }); });
  expect(StyleSheet.flatten(view.getByTestId('stats-МФУ').props.style).flexBasis).toBe(380);
});

it('keeps clear and active filters independently accessible in the search row', async () => {
  const onClear = jest.fn();
  const onPress = jest.fn();
  const view = await render(<NativeSearchRow
    tokens={tokens} value="офис" onChangeText={jest.fn()} onClear={onClear}
    filter={{ count: 2, testID: 'filters', onPress }}
  />);
  const button = view.getByRole('button', { name: 'Фильтры. Активно: 2' });
  expect(button.props.accessibilityState.selected).toBe(true);
  await fireEvent.press(view.getByRole('button', { name: 'Очистить поиск' }));
  expect(onClear).toHaveBeenCalledTimes(1);
  expect(onPress).not.toHaveBeenCalled();
  await fireEvent.press(button);
  expect(onPress).toHaveBeenCalledTimes(1);
  await view.rerender(<NativeSearchRow tokens={tokens} value="" onChangeText={jest.fn()} onClear={onClear} />);
  expect(view.queryByRole('button')).toBeNull();
});

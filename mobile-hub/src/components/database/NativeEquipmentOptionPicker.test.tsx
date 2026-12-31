import { fireEvent, render } from '@testing-library/react-native';
import { getFluentTokens } from '../../theme/fluentTokens';
import { NativeEquipmentOptionPicker } from './NativeEquipmentOptionPicker';

it('searches a large department list once per set of names and selects the refreshed department', async () => {
  let reads = 0;
  const options = Array.from({ length: 2000 }, (_, id) => ({
    id,
    get name() { reads++; return `Отдел ${id}`; },
  }));
  const props = {
    visible: true, title: 'Отдел', selectedId: null, tokens: getFluentTokens('dark'),
    onSelect: jest.fn(), onClose: jest.fn(),
  };
  const view = await render(<NativeEquipmentOptionPicker {...props} options={options} />);
  reads = 0;
  const input = view.getByLabelText('Поиск: Отдел');
  for (const term of ['и', 'ин', 'инж', 'инже', 'инжен']) {
    await fireEvent.changeText(input, term);
    expect(view.getByText('Ничего не найдено')).toBeTruthy();
  }
  const searchReads = reads;
  const next = [...options];
  next[1999] = { id: 1999, name: 'Инженерный отдел' };
  await view.rerender(<NativeEquipmentOptionPicker {...props} options={next} />);
  await fireEvent.press(view.getByText('Инженерный отдел'));
  expect(props.onSelect).toHaveBeenCalledWith(1999);
  expect(searchReads).toBe(options.length);
});

it('does not apply the previous query to the next catalog while the picker is closed', async () => {
  const props = {
    selectedId: null, tokens: getFluentTokens('dark'), onSelect: jest.fn(), onClose: jest.fn(),
  };
  const view = await render(<NativeEquipmentOptionPicker {...props} visible title="Отдел"
    options={[{ id: 1, name: 'Инженеры' }]} />);
  await fireEvent.changeText(view.getByLabelText('Поиск: Отдел'), 'инж');
  const last = jest.fn(() => 'Склад');
  const locations = Array.from({ length: 2000 }, (_, id) => ({
    id, get name() { return id === 1999 ? last() : 'Офис ' + id; },
  }));
  const picker = (visible: boolean) => <NativeEquipmentOptionPicker {...props} visible={visible}
    title="Размещение" options={locations} />;
  await view.rerender(picker(false));
  expect(last).not.toHaveBeenCalled();
  await view.rerender(picker(true));
  expect(view.getByLabelText('Поиск: Размещение').props.value).toBe('');
  await fireEvent.press(view.getByText('Офис 0'));
  expect(props.onSelect).toHaveBeenCalledWith(0);
});

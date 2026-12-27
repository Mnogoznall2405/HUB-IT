import { useState } from 'react';
import { Text } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';
import { getFluentTokens } from '../../theme/fluentTokens';
import { splitMailRecipients } from '../../mail/nativeMailModel';
import { NativeMailRecipientInput } from './NativeMailRecipientInput';

function Harness({ initial = '', disabled = false }: { initial?: string; disabled?: boolean }) {
  const [value, setValue] = useState(initial);
  return <><NativeMailRecipientInput label="Кому" value={value} onChangeText={setValue} onFocus={() => {}}
    tokens={getFluentTokens('light')} disabled={disabled} testID="to" />
    <Text testID="recipients">{JSON.stringify(splitMailRecipients(value))}</Text></>;
}

it('shows typed addresses as display chips and renders invalid segments raw', async () => {
  const view = await render(<Harness />);
  await fireEvent.changeText(view.getByLabelText('Кому'), 'ivan@example.com; broken; other@example.com');
  expect(view.getByTestId('to-chips')).toBeTruthy();
  expect(view.getByText('ivan@example.com')).toBeTruthy();
  expect(view.getByText('broken')).toBeTruthy();
  expect(view.getByText('other@example.com')).toBeTruthy();
  // the raw string is the single source of truth and is not rewritten
  expect(view.getByLabelText('Кому').props.value).toBe('ivan@example.com; broken; other@example.com');
});

it('tapping the chips returns to the text input with the string unchanged', async () => {
  const view = await render(<Harness initial="broken; keep@example.com; unfinished" />);
  await fireEvent.press(view.getByTestId('to-chips'));
  expect(view.getByLabelText('Кому').props.value).toBe('broken; keep@example.com; unfinished');
  await fireEvent.changeText(view.getByLabelText('Кому'), 'fixed@example.com; keep@example.com');
  await fireEvent(view.getByLabelText('Кому'), 'blur');
  expect(view.getByText('fixed@example.com')).toBeTruthy();
  expect(view.getByText('keep@example.com')).toBeTruthy();
  expect(view.queryByText('broken')).toBeNull();
  expect(view.queryByText('unfinished')).toBeNull();
});

it('removes a recipient by editing the string and keeps the rest of the text', async () => {
  const view = await render(<Harness initial="first@example.com; second@example.com; search" />);
  await fireEvent.press(view.getByTestId('to-chips'));
  await fireEvent.changeText(view.getByLabelText('Кому'), 'second@example.com; search');
  expect(view.getByLabelText('Кому').props.value).toBe('second@example.com; search');
  expect(view.getByTestId('recipients').props.children).toBe('["second@example.com","search"]');
});

it('locks chip editing during sending', async () => {
  const view = await render(<Harness initial="first@example.com; " disabled />);
  const chips = view.getByTestId('to-chips');
  expect(chips.props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(chips);
  expect(view.getByLabelText('Кому').props.editable).toBe(false);
  expect(view.getByLabelText('Кому').props.value).toBe('first@example.com; ');
  expect(view.getByTestId('recipients').props.children).toBe('["first@example.com"]');
});

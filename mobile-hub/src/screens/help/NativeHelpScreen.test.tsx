import { fireEvent, render } from '@testing-library/react-native';
import { NativeHelpScreen } from './NativeHelpScreen';

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({ hasPermission: () => true, offlineMode: false }),
}));
jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'system' } }),
}));
jest.mock('../../components/help/NativeKbArticleSheet', () => ({ NativeKbArticleSheet: () => null }));
jest.mock('../../files/nativeAttachmentDownloads', () => ({}));
jest.mock('../../help/nativeKbFiles', () => ({}));
jest.mock('../../api/kbApi', () => ({
  getKbCategories: async () => Array.from({ length: 12 }, (_, order) => ({
    id: String(order), title: 'Раздел ' + order, order,
  })),
  listKbArticles: async () => ({
    items: Array.from({ length: 12 }, (_, index) => ({
      id: String(index), category: String(index), title: index === 0 ? 'Печать' : 'Статья ' + index,
      tags: [], attachments: [],
    })),
  }),
}));

it('keeps the active category visible with zero results and restores matches when cleared', async () => {
  const view = await render(<NativeHelpScreen />);
  const open = async () => fireEvent.press(await view.findByTestId('native-help-category-current'));
  expect(await view.findByText('Статей: 12')).toBeTruthy();
  expect(view.queryByTestId('native-help-category-11')).toBeNull();
  await open();
  await fireEvent.press(await view.findByTestId('native-help-category-11'));
  expect(await view.findByText('Статей: 1')).toBeTruthy();
  await fireEvent.changeText(view.getByTestId('native-help-search'), 'печать');
  expect(await view.findByText('Раздел 11 · 0')).toBeTruthy();
  expect(view.getByText('По запросу ничего не найдено.')).toBeTruthy();
  await open();
  await fireEvent.press(await view.findByTestId('native-help-category-all'));
  expect(await view.findByText('Печать')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Очистить поиск'));
  expect(await view.findByText('Статей: 12')).toBeTruthy();
});

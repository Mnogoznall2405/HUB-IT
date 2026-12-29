import { act, render } from '@testing-library/react-native';
import { Appearance, Text } from 'react-native';
import { useWorkspaceTokens } from './workspaceTokens';

afterEach(() => { jest.restoreAllMocks(); });

it('shares appearance updates across mounted screens and disconnects when the theme is pinned', async () => {
  let scheme: 'light' | 'dark' = 'dark';
  jest.spyOn(Appearance, 'getColorScheme').mockImplementation(() => scheme);
  const callbacks = new Set<Parameters<typeof Appearance.addChangeListener>[0]>();
  jest.spyOn(Appearance, 'addChangeListener').mockImplementation(listener => {
    callbacks.add(listener);
    return { remove: () => { callbacks.delete(listener); } };
  });
  let renders = 0;
  function Screen({ mode }: { mode: string }) {
    renders++;
    const tokens = useWorkspaceTokens(mode);
    return <Text>{tokens.scheme}</Text>;
  }
  const screens = (mode: string) => <>{Array.from({ length: 20 }, (_, i) => <Screen key={i} mode={mode} />)}</>;
  const view = await render(screens('system'));
  expect(view.getAllByText('dark')).toHaveLength(20);
  const system = callbacks.size;
  const change = async (value: 'light' | 'dark') => act(async () => {
    scheme = value;
    callbacks.forEach(callback => callback({ colorScheme: value }));
  });
  await change('light');
  expect(view.getAllByText('light')).toHaveLength(20);
  await view.rerender(screens('dark'));
  renders = 0;
  await change('dark');
  await change('light');
  expect(view.getAllByText('dark')).toHaveLength(20);
  expect({ system, pinned: callbacks.size, renders }).toEqual({ system: 1, pinned: 0, renders: 0 });
  await view.rerender(screens('system'));
  expect(view.getAllByText('light')).toHaveLength(20);
  await view.unmount();
  expect(callbacks.size).toBe(0);
});

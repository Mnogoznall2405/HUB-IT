import { act, fireEvent, render } from '@testing-library/react-native';
import { runInNewContext } from 'vm';
import { StyleSheet } from 'react-native';
import { getFluentTokens } from '../../theme/fluentTokens';
import { workspaceTokens } from '../../theme/workspaceTokens';
import { NativeMailHtmlBody } from './NativeMailHtmlBody';

let mockDimensions = { width: 360, height: 800, scale: 1, fontScale: 1 };
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true, default: () => mockDimensions,
}));
const props = { bodyHtml: '<p>Кириллица <b>письма</b></p>', plainText: 'Кириллица письма', tokens: getFluentTokens('light') };
beforeEach(() => { mockDimensions = { width: 360, height: 800, scale: 1, fontScale: 1 }; });

it.each(['dark', 'light'] as const)('reads HTML on the same surface as the message header in %s mode', async scheme => {
  const tokens = workspaceTokens(scheme);
  const html = '<body bgcolor="#ffffff"><p style="color:#111;background:white">Заявка</p>'
    + '<blockquote>Ответ</blockquote><a href="https://example.org/">Подробнее</a></body>';
  const view = await render(<NativeMailHtmlBody {...props} bodyHtml={html} tokens={tokens} flat />);
  const body = view.getByTestId('native-mail-html-body');
  expect(StyleSheet.flatten(body.props.style).backgroundColor).toBe(tokens.panelSolid);
  expect(StyleSheet.flatten(body.props.containerStyle).backgroundColor).toBe(tokens.panelSolid);
  expect(body.props.source.html).toContain('background:' + tokens.panelSolid);
  expect(body.props.source.html).toContain('<blockquote>Ответ</blockquote>');
  expect(body.props.source.html).toContain('https://example.org/');
  if (scheme === 'dark') {
    expect(body.props.source.html).not.toMatch(/#1b1f26|#222832|color:#111|background:white/i);
    expect(body.props.source.html).toContain('color:#8cc8ff!important');
  }
});

it('fits short letters, ignores duplicate measurements and follows a late inline image', async () => {
  const view = await render(<NativeMailHtmlBody {...props} />);
  const web = () => view.getByTestId('native-mail-html-body');
  const body = { scrollHeight: 108, offsetHeight: 108 };
  const root = { clientHeight: 420, scrollHeight: 420, offsetHeight: 108 };
  const reports: string[] = [];
  const frames: Array<() => void> = [];
  const timers: Array<() => void> = [];
  const listeners: Record<string, () => void> = {};
  const image = { addEventListener: (key: string, handler: () => void) => { listeners[key] = handler; } };
  const requestAnimationFrame = (fn: () => void) => frames.push(fn);
  runInNewContext(web().props.injectedJavaScript, {
    window: { requestAnimationFrame, addEventListener: jest.fn(), ReactNativeWebView: {
      postMessage: (data: string) => reports.push(data),
    } },
    document: { body, documentElement: root, images: [image], addEventListener: jest.fn() },
    requestAnimationFrame, setTimeout: (fn: () => void) => timers.push(fn),
  });
  const flush = () => frames.splice(0).forEach(fn => fn());
  flush();
  for (const tick of timers) { tick(); flush(); }
  const deliver = (data: string) => fireEvent(web(), 'message', { nativeEvent: { data } });
  await deliver(reports[0]);
  expect(StyleSheet.flatten(web().props.style).height).toBe(108);
  expect(reports).toHaveLength(1);
  body.offsetHeight = body.scrollHeight = root.scrollHeight = root.offsetHeight = 610;
  listeners.load();
  listeners.load();
  flush();
  expect(reports).toHaveLength(2);
  await deliver(reports[1]);
  expect(StyleSheet.flatten(web().props.style).height).toBe(610);
});

it('ignores a stale measurement after the same letter receives new HTML', async () => {
  const view = await render(<NativeMailHtmlBody {...props} />);
  const web = () => view.getByTestId('native-mail-html-body');
  const late = web().props.onMessage;
  const height = (value: number) => ({ nativeEvent: { data: JSON.stringify({ type: 'mail-height', height: value }) } });
  await view.rerender(<NativeMailHtmlBody {...props} bodyHtml="<p>Обновлено</p>" />);
  await fireEvent(web(), 'message', height(132));
  await act(async () => late(height(24000)));
  expect(StyleSheet.flatten(web().props.style).height).toBe(132);
  expect(web().props.scrollEnabled).toBe(false);
});

it('does not expose a previously measured light document while switching to dark mode', async () => {
  const view = await render(<NativeMailHtmlBody {...props} />);
  const body = () => view.getByTestId('native-mail-html-body');
  const measure = () => fireEvent(body(), 'message', { nativeEvent: { data: JSON.stringify({ type: 'mail-height', height: 120 }) } });
  await measure();
  expect(StyleSheet.flatten(body().props.style).opacity).toBe(1);
  const tokens = getFluentTokens('dark');
  await view.rerender(<NativeMailHtmlBody {...props} tokens={tokens} />);
  expect(StyleSheet.flatten(body().props.style).opacity).toBe(0);
  expect(StyleSheet.flatten(body().props.containerStyle).backgroundColor).toBe(tokens.panelSolid);
  await measure();
  expect(StyleSheet.flatten(body().props.style).opacity).toBe(1);
});

it('updates Android text zoom when the system font scale changes', async () => {
  const view = await render(<NativeMailHtmlBody {...props} />);
  expect(view.getByTestId('native-mail-html-body').props.textZoom).toBe(100);
  mockDimensions = { ...mockDimensions, fontScale: 2 };
  await view.rerender(<NativeMailHtmlBody {...props} />);
  expect(view.getByTestId('native-mail-html-body').props.textZoom).toBe(200);
});

it('resizes a long document on rotation without waiting for another height event', async () => {
  const view = await render(<NativeMailHtmlBody {...props} />);
  await fireEvent(view.getByTestId('native-mail-html-body'), 'message', { nativeEvent: { data: JSON.stringify({ type: 'mail-height', height: 30_000 }) } });
  mockDimensions = { ...mockDimensions, width: 800, height: 360 };
  await view.rerender(<NativeMailHtmlBody {...props} />);
  expect(StyleSheet.flatten(view.getByTestId('native-mail-html-body').props.style).height).toBe(259);
});

it.each(['error', 'renderProcessGone'])('offers readable text and an explicit renderer retry after %s', async (event) => {
  const view = await render(<NativeMailHtmlBody {...props} />);
  await fireEvent(view.getByTestId('native-mail-html-body'), event, { nativeEvent: {} });
  expect(view.queryByTestId('native-mail-html-body')).toBeNull();
  expect(view.getByText('Кириллица письма')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Показать оформление письма'));
  expect(view.getByTestId('native-mail-html-body')).toBeTruthy();
});

it('lets the reader choose text without executing or showing markup', async () => {
  const view = await render(<NativeMailHtmlBody {...props} plainText={null} bodyHtml="<script>secretCode()</script><p>Текст<br>письма</p>" />);
  await fireEvent.press(view.getByLabelText('Читать письмо как текст'));
  expect(view.queryByTestId('native-mail-html-body')).toBeNull();
  expect(view.getByTestId('native-mail-html-web-fallback').props.children).toBe('Текст\nписьма');
});

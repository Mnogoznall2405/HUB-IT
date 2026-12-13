import { render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { FeedPostCard } from './FeedPostCard';
import { getFluentTokens } from '../theme/fluentTokens';

describe('FeedPostCard', () => {
  it('keeps a long unbroken title inside the card row', async () => {
    const title = `ОченьДлинноеНазваниеБезПробелов${'0123456789'.repeat(12)}`;
    const view = await render(
      <FeedPostCard
        post={{ id: 'post-1', title, body: 'Короткий текст' }}
        tokens={getFluentTokens('light')}
      />,
    );

    // Jest cannot reproduce react-native-web flex geometry; this guards the
    // critical shrinking input that prevented horizontal overflow in the browser.
    expect(StyleSheet.flatten(view.getByText(title).props.style)).toMatchObject({
      flex: 1,
      minWidth: 0,
    });
  });
});

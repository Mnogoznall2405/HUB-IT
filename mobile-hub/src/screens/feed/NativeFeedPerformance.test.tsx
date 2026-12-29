import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as feedApi from '../../api/feedApi';
import type { FeedPost } from '../../feed/feedFormat';
import { NativeFeedInboxScreen } from './NativeFeedInboxScreen';

const mockFeedPostCardRender = jest.fn();

jest.mock('expo-router', () => {
  const React = require('react');
  return {
    router: { push: jest.fn() },
    usePathname: () => '/feed',
    useFocusEffect: (callback: () => void | (() => void)) => {
      React.useEffect(() => {
        const cleanup = callback();
        return typeof cleanup === 'function' ? cleanup : undefined;
      }, [callback]);
    },
  };
});

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'ivanov', role: 'user' },
    offlineMode: false,
    hasPermission: (permission: string) => permission === 'announcements.read',
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../api/feedApi', () => ({
  createFeedCategory: jest.fn(),
  deleteFeedCategory: jest.fn(),
  listFeedCategories: jest.fn(),
  listFeedTags: jest.fn(),
  listManagedFeedPosts: jest.fn(),
  listFeedPosts: jest.fn(),
  markFeedPostRead: jest.fn(),
  removeFeedReaction: jest.fn(),
  setFeedBookmark: jest.fn(),
  setFeedReaction: jest.fn(),
  updateFeedCategory: jest.fn(),
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeCollectionSnapshot: jest.fn(async () => null),
  writeNativeCollectionSnapshot: jest.fn(async () => undefined),
}));

jest.mock('../../feed/FeedPostCard', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return {
    FeedPostCard: React.memo(({ post }: { post: { id: string; title: string } }) => {
      mockFeedPostCardRender(post.id);
      return React.createElement(Text, null, post.title);
    }),
  };
});

const posts: FeedPost[] = Array.from({ length: 30 }, (_, index) => ({
  id: `post-${index}`,
  title: `Post ${String(index).padStart(2, '0')}`,
  preview: 'Preview',
  body: 'Body',
  author_full_name: 'Author',
  published_at: '2026-09-02T10:00:00+05:00',
  comments_count: 0,
  is_unread: false,
  reaction_counts: {},
  viewer_reaction: null,
  viewer_bookmarked: false,
  comments_enabled: true,
}));

const mockedApi = feedApi as jest.Mocked<typeof feedApi>;

it('does not rerender mounted feed cards for a draft keystroke or refresh spinner', async () => {
  mockedApi.listFeedPosts
    .mockResolvedValueOnce({ items: posts, total: posts.length, unread_total: 0 })
    .mockReturnValueOnce(new Promise(() => undefined));
  mockedApi.listFeedCategories.mockResolvedValue([]);
  mockedApi.listFeedTags.mockResolvedValue([]);

  const view = await render(<NativeFeedInboxScreen />);
  await waitFor(() => expect(view.getByText('Post 00')).toBeTruthy());
  mockFeedPostCardRender.mockClear();

  await fireEvent.changeText(view.getByTestId('feed-search-input'), 'p');
  const draftTypingRenders = mockFeedPostCardRender.mock.calls.length;
  mockFeedPostCardRender.mockClear();

  await act(async () => {
    view.getByTestId('feed-post-list').props.onRefresh();
  });
  const refreshSpinnerRenders = mockFeedPostCardRender.mock.calls.length;

  expect({ draftTypingRenders, refreshSpinnerRenders }).toEqual({
    draftTypingRenders: 0,
    refreshSpinnerRenders: 0,
  });
});

it('renders one changed feed card when the server refreshes 30 posts', async () => {
  mockedApi.listFeedCategories.mockResolvedValue([]);
  mockedApi.listFeedTags.mockResolvedValue([]);
  mockedApi.listFeedPosts.mockReset()
    .mockResolvedValueOnce({ items: posts, total: posts.length, unread_total: 0 })
    .mockResolvedValueOnce({
      items: posts.map((post, index) => ({ ...post, title: index === 0 ? 'Edited post' : post.title })),
      total: posts.length,
      unread_total: 0,
    });
  const view = await render(<NativeFeedInboxScreen />);
  await view.findByText('Post 09');
  mockFeedPostCardRender.mockClear();
  await act(async () => { view.getByTestId('feed-post-list').props.onRefresh(); });
  expect(await view.findByText('Edited post')).toBeTruthy();
  expect(mockFeedPostCardRender).toHaveBeenCalledTimes(1);
  expect(mockFeedPostCardRender).toHaveBeenCalledWith(posts[0].id);
});

it.each([false, true])('keeps every post when two end events precede React commit (response between events: %s)', async (fastResponse) => {
  mockedApi.listFeedCategories.mockResolvedValue([]);
  mockedApi.listFeedTags.mockResolvedValue([]);
  mockedApi.listFeedPosts.mockReset().mockImplementation(async ({ offset = 0 } = {}) => ({
    items: posts.slice(offset, offset + 1), total: 3, unread_total: 0,
  }));
  const view = await render(<NativeFeedInboxScreen />);
  await view.findByText('Post 00');
  const end = () => view.getByTestId('feed-post-list').props.onEndReached();
  await act(async () => {
    end();
    if (fastResponse) await Promise.resolve();
    end();
  });
  if (!fastResponse) await act(async () => { end(); });
  expect(await view.findByText('Post 02')).toBeTruthy();
  expect(view.getByText('Post 00')).toBeTruthy();
  expect(view.getByText('Post 01')).toBeTruthy();
  expect(mockedApi.listFeedPosts.mock.calls.map(([params]) => params?.offset)).toEqual([0, 1, 2]);
});

it('keeps the first page refresh when an end event fires in the same frame', async () => {
  mockedApi.listFeedCategories.mockResolvedValue([]);
  mockedApi.listFeedTags.mockResolvedValue([]);
  mockedApi.listFeedPosts.mockReset()
    .mockResolvedValueOnce({ items: [posts[0]], total: 2, unread_total: 0 })
    .mockImplementation(async ({ offset = 0 } = {}) => ({
      items: [offset === 0 ? posts[2] : posts[1]], total: 2, unread_total: 0,
    }));
  const view = await render(<NativeFeedInboxScreen />);
  await view.findByText('Post 00');
  await act(async () => {
    const list = view.getByTestId('feed-post-list');
    list.props.onRefresh();
    list.props.onEndReached();
  });
  expect(mockedApi.listFeedPosts.mock.calls.map(([params]) => params?.offset)).toEqual([0, 0]);
  expect(view.getByText('Post 02')).toBeTruthy();
  expect(view.queryByText('Post 00')).toBeNull();
});

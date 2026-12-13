import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { FlatList } from 'react-native';
import { NativeFeedPostScreen } from './NativeFeedPostScreen';
import * as feedApi from '../../api/feedApi';
import * as feedFiles from '../../feed/nativeFeedFiles';
import * as snapshotCache from '../../cache/nativeSnapshotCache';
import { DEFAULT_PREFERENCES, type UserPreferences } from '../../preferences/preferenceNormalizers';

let mockAuth: {
  user: { id: number; username: string; role: string; permissions: string[] };
  hasPermission: (permission: string) => boolean;
  offlineMode?: boolean;
};

let mockPreferences: {
  preferences: UserPreferences;
  loading: boolean;
  refreshPreferences: jest.Mock;
  savePreferences: jest.Mock;
};

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => mockAuth,
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => mockPreferences,
}));

jest.mock('../../api/feedApi', () => ({
  listFeedPosts: jest.fn(),
  listManagedFeedPosts: jest.fn(),
  listFeedCategories: jest.fn(),
  listFeedTags: jest.fn(),
  createFeedCategory: jest.fn(),
  updateFeedCategory: jest.fn(),
  deleteFeedCategory: jest.fn(),
  transformFeedMarkdown: jest.fn(),
  getFeedPost: jest.fn(),
  markFeedPostRead: jest.fn(),
  acknowledgeFeedPost: jest.fn(),
  setFeedReaction: jest.fn(),
  removeFeedReaction: jest.fn(),
  listFeedReactionUsers: jest.fn(),
  getFeedAnalytics: jest.fn(),
  setFeedBookmark: jest.fn(),
  listFeedComments: jest.fn(),
  createFeedComment: jest.fn(),
  updateFeedComment: jest.fn(),
  deleteFeedComment: jest.fn(),
  deleteFeedPost: jest.fn(),
  setFeedCommentReaction: jest.fn(),
  voteFeedPoll: jest.fn(),
  buildFeedAttachmentUrl: jest.fn(() => ''),
  buildFeedCommentAttachmentUrl: jest.fn(() => ''),
  createFeedPost: jest.fn(),
  createFeedDraft: jest.fn(),
  updateFeedPost: jest.fn(),
  publishFeedPost: jest.fn(),
  archiveFeedPost: jest.fn(),
  getFeedRecipients: jest.fn(),
  uploadFeedAttachment: jest.fn(),
  reorderFeedAttachments: jest.fn(),
  deleteFeedAttachment: jest.fn(),
}));

jest.mock('../../feed/nativeFeedFiles', () => ({
  pickNativeFeedFiles: jest.fn(),
  downloadNativeFeedAttachment: jest.fn(),
  openNativeFeedFile: jest.fn(),
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeCollectionSnapshot: jest.fn(async () => null),
  writeNativeCollectionSnapshot: jest.fn(async () => true),
  readNativeEntitySnapshot: jest.fn(async () => null),
  writeNativeEntitySnapshot: jest.fn(async () => undefined),
}));

const mockedUseLocalSearchParams = useLocalSearchParams as jest.Mock;

const samplePost = {
  id: 'post-1',
  title: 'Новости компании',
  preview: 'Короткое описание',
  body: 'Полный текст публикации',
  author_full_name: 'Иван Петров',
  published_at: '2026-08-06T10:00:00Z',
  comments_count: 1,
  is_unread: true,
  reaction_counts: { like: 2 },
  viewer_reaction: null,
  viewer_bookmarked: false,
  comments_enabled: true,
};


beforeEach(() => {
  jest.clearAllMocks();
  mockAuth = { user: { id: 1, username: 'audit', role: 'admin', permissions: [] }, hasPermission: () => true, offlineMode: false };
  mockPreferences = { preferences: DEFAULT_PREFERENCES, loading: false, refreshPreferences: jest.fn(), savePreferences: jest.fn() };
  mockedUseLocalSearchParams.mockReturnValue({ postId: 'post-1' });
  (feedApi.getFeedPost as jest.Mock).mockResolvedValue({ ...samplePost, is_unread: false });
  (feedApi.markFeedPostRead as jest.Mock).mockResolvedValue({ ...samplePost, is_unread: false });
  (feedApi.listFeedReactionUsers as jest.Mock).mockResolvedValue({ items: [], total: 0, next_offset: null });
  (feedApi.getFeedAnalytics as jest.Mock).mockResolvedValue({ items: [], summary: {}, items_total: 0, next_offset: null });
});
it.each([100, 500])('keeps a %i-reply thread virtualized and supports collapse', async count => {
  (feedApi.listFeedComments as jest.Mock).mockImplementation((_id, options = {}) => Promise.resolve({
    items: options.rootCommentId ? Array.from({ length: count }, (_, i) => ({ id: `reply-${i}`, body: `Audit reply ${i}`, root_comment_id: 'root' })) : [{ id: 'root', body: 'Audit root', reply_count: count }],
    total: options.rootCommentId ? count : 1, comments_total: count + 1, next_offset: null,
  }));
  const view = await render(<NativeFeedPostScreen />);
  await view.findByText('Audit root');
  await act(async () => { fireEvent.press(view.getByTestId('feed-comment-replies-root')); });
  await waitFor(() => expect(view.getAllByText(/^Audit reply /)).toHaveLength(11));
  await act(async () => { fireEvent.press(view.getByTestId('feed-comment-replies-root')); });
  expect(view.queryAllByText(/^Audit reply /)).toHaveLength(0);
  expect(view.getByText('Audit root')).toBeTruthy();
});

describe('notification comment target', () => {
  const root = { id: 'root', body: 'Thread', reply_count: 1 };
  const reply = { id: 'reply', body: 'Target reply', root_comment_id: root.id };
  const target = (commentId: string) => mockedUseLocalSearchParams.mockReturnValue({ postId: samplePost.id, commentId });
  const advance = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

  beforeEach(() => {
    jest.useFakeTimers();
    target(reply.id);
    (feedApi.listFeedComments as jest.Mock).mockImplementation(async (_id, options) => ({
      items: options.rootCommentId ? [reply] : [root], total: 1, next_offset: null,
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('scrolls once per destination, allows collapse and reuses loaded replies', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => undefined);
    const view = await render(<NativeFeedPostScreen />);
    await advance(100);
    await advance(500);
    expect(view.getByText(reply.body)).toBeTruthy();
    expect(scroll.mock.calls.map(([args]) => args.index)).toEqual([1]);
    await fireEvent.press(view.getByTestId('feed-comment-replies-root'));
    await advance(500);
    expect(view.queryByText(reply.body)).toBeNull();

    target(root.id);
    await view.rerender(<NativeFeedPostScreen />);
    await advance(100);
    await advance(500);
    target(reply.id);
    await view.rerender(<NativeFeedPostScreen />);
    await advance(100);
    expect(scroll.mock.calls.map(([args]) => args.index)).toEqual([1, 0, 1]);
    expect(feedApi.listFeedComments).toHaveBeenCalledTimes(2);
  });

  it('stops searching after the tenth branch contains the target', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => undefined);
    const roots = Array.from({ length: 10 }, (_, index) => ({ ...root, id: `r${index}` }));
    (feedApi.listFeedComments as jest.Mock).mockImplementation(async (_id, { rootCommentId }) => ({
      items: !rootCommentId ? roots : rootCommentId === 'r9' ? [{ ...reply, root_comment_id: 'r9' }] : [],
      next_offset: null,
    }));
    await render(<NativeFeedPostScreen />);
    for (let tick = 0; tick < 10; tick++) await advance(100);
    expect(scroll.mock.calls.map(([args]) => args.index)).toEqual([10]);
    expect((feedApi.listFeedComments as jest.Mock).mock.calls.filter(([, opts]) => opts.rootCommentId)).toHaveLength(10);
  });

  it('uses a cached reply as a hint but displays its current text at the refreshed index', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => undefined);
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValueOnce({
      data: { post: samplePost, comments: [root], replies: { root: [{ ...reply, body: 'Old text' }] } },
    });
    let finish!: (post: typeof samplePost) => void;
    (feedApi.getFeedPost as jest.Mock).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    (feedApi.listFeedComments as jest.Mock).mockResolvedValueOnce({
      items: [{ id: 'other', body: 'New thread', reply_count: 1 }, root], total: 2,
    });
    const view = await render(<NativeFeedPostScreen />);
    await advance(500);
    await act(async () => { finish(samplePost); });
    await advance(100);
    await advance(500);
    expect(view.getByText(reply.body)).toBeTruthy();
    expect(scroll.mock.calls.map(([args]) => args.index)).toEqual([2]);
    expect(feedApi.listFeedComments).toHaveBeenCalledTimes(2);
    expect(feedApi.listFeedComments).toHaveBeenLastCalledWith(samplePost.id, expect.objectContaining({ rootCommentId: root.id }));
  });

  it('cancels a stale retry and retries the active unmeasured row only once', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(function (this: FlatList, { index }) {
      this.props.onScrollToIndexFailed?.({ index, averageItemLength: 96, highestMeasuredFrameIndex: 0 });
    });
    jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
    const view = await render(<NativeFeedPostScreen />);
    await advance(100);
    target(root.id);
    await view.rerender(<NativeFeedPostScreen />);
    await advance(1000);
    expect(scroll.mock.calls.map(([args]) => args.index)).toEqual([1, 0, 0]);
  });
});

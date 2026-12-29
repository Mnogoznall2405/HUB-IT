import { act, renderHook } from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useThreadBack } from './useThreadBack';

jest.mock('../../api/chatApi', () => ({
  markConversationRead: jest.fn(async () => undefined),
}));

const mockedParams = useLocalSearchParams as jest.Mock;
const mockedCanGoBack = router.canGoBack as jest.Mock;

function buildParams() {
  const ref = <T,>(value: T) => ({ current: value });
  return {
    conversationId: 'conversation-1',
    userId: 1,
    offlineMode: false,
    mountedRef: ref(true),
    leaveInFlightRef: ref(false),
    requestLeave: (onAllowed: () => void) => onAllowed(),
    messagesRef: ref([]),
    actionMessage: null,
    setActionMessage: jest.fn(),
    voiceRecording: false,
    attachmentDraftClientMessageIdRef: ref(''),
    sheets: {
      profileMember: null,
      setProfileMember: jest.fn(),
      infoVisible: false,
      setInfoVisible: jest.fn(),
      renameVisible: false,
      setRenameVisible: jest.fn(),
      memberPickerVisible: false,
      setMemberPickerVisible: jest.fn(),
      taskPickerVisible: false,
      setTaskPickerVisible: jest.fn(),
      stickerPickerVisible: false,
      setStickerPickerVisible: jest.fn(),
      emojiPickerVisible: false,
      setEmojiPickerVisible: jest.fn(),
      pollCreateVisible: false,
      setPollCreateVisible: jest.fn(),
    },
    composer: {
      attachmentDraftFiles: [],
      setAttachmentDraftFiles: jest.fn(),
      setAttachmentDraftError: jest.fn(),
      attachmentPickerVisible: false,
      setAttachmentPickerVisible: jest.fn(),
      imageEditorFile: null,
      setImageEditorFile: jest.fn(),
      cancelVoiceRef: ref(null),
    },
    forward: {
      forwardSource: null,
      setForwardSource: jest.fn(),
      forwardInFlightRef: ref(false),
      setForwardProgress: jest.fn(),
      setForwardError: jest.fn(),
      setForwardQueue: jest.fn(),
    },
    selection: { selectedMessageIds: [], clearSelection: jest.fn() },
    search: {
      searchOpen: false,
      setSearchOpen: jest.fn(),
      setSearchResults: jest.fn(),
      setSearchCompleted: jest.fn(),
    },
    attachments: {
      attachmentActionTarget: null,
      setAttachmentActionTarget: jest.fn(),
      saveToMyFilesTarget: null,
      setSaveToMyFilesTarget: jest.fn(),
      mediaViewer: null,
      closeMediaViewer: jest.fn(),
    },
  } as unknown as Parameters<typeof useThreadBack>[0];
}

describe('useThreadBack workspace-aware leave', () => {
  it('unlocks a dropped back action for another guarded tap without navigating automatically', async () => {
    jest.useFakeTimers();
    try {
      mockedParams.mockReturnValue({});
      mockedCanGoBack.mockReturnValue(true);
      const params = buildParams();
      const requestLeave = jest.fn((allow: () => void) => allow());
      params.requestLeave = requestLeave;
      const view = await renderHook(() => useThreadBack(params));
      await act(async () => {
        view.result.current.handleThreadBack();
        view.result.current.handleThreadBack();
      });
      expect(requestLeave).toHaveBeenCalledTimes(1);
      requestLeave.mockImplementationOnce(() => undefined); // unsaved draft, user declines
      await act(async () => { jest.advanceTimersByTime(1000); });
      expect(requestLeave).toHaveBeenCalledTimes(1);
      await act(async () => { view.result.current.handleThreadBack(); });
      expect(requestLeave).toHaveBeenCalledTimes(2);
      expect(router.back).toHaveBeenCalledTimes(1);
      await act(async () => { view.result.current.handleThreadBack(); });
      expect(router.back).toHaveBeenCalledTimes(2);
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a delayed draft confirmation for a previous conversation', async () => {
    mockedParams.mockReturnValue({});
    mockedCanGoBack.mockReturnValue(true);
    const params = buildParams();
    let approve!: () => void;
    params.requestLeave = (allow) => { approve = allow; };
    const view = await renderHook((conversationId: string) => useThreadBack({ ...params, conversationId }),
      { initialProps: 'first' });
    await act(async () => { view.result.current.handleThreadBack(); });
    await view.rerender('second');
    await act(async () => { approve(); });
    expect(router.back).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('defers an embedded thread exit to its task even when the chat stack is empty', async () => {
    mockedParams.mockReturnValue({});
    mockedCanGoBack.mockReturnValue(false);
    const onEmbeddedBack = jest.fn();
    const view = await renderHook(() => useThreadBack({ ...buildParams(), onEmbeddedBack }));
    await act(async () => { view.result.current.handleThreadBack(); });
    expect(onEmbeddedBack).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('navigates to the ИИ inbox when the thread was opened with workspace=ai', async () => {
    mockedParams.mockReturnValue({ workspace: 'ai' });
    mockedCanGoBack.mockReturnValue(true);
    const view = await renderHook(() => useThreadBack(buildParams()));
    await act(async () => view.result.current.leaveThread());
    expect(router.navigate).toHaveBeenCalledWith('/(shell)/chat?workspace=ai');
    expect(router.back).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('replaces the route with the ИИ inbox when there is no stack to go back to', async () => {
    mockedParams.mockReturnValue({ workspace: 'ai' });
    mockedCanGoBack.mockReturnValue(false);
    const view = await renderHook(() => useThreadBack(buildParams()));
    await act(async () => view.result.current.leaveThread());
    expect(router.replace).toHaveBeenCalledWith('/(shell)/chat?workspace=ai');
    expect(router.navigate).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();
    await view.unmount();
  });

  it.each([{}, { workspace: 'bogus' }, { workspace: ['bogus'] }])(
    'keeps the plain back navigation without a valid workspace: %j',
    async (params) => {
      mockedParams.mockReturnValue(params);
      mockedCanGoBack.mockReturnValue(true);
      const view = await renderHook(() => useThreadBack(buildParams()));
      await act(async () => view.result.current.leaveThread());
      expect(router.back).toHaveBeenCalledTimes(1);
      expect(router.navigate).not.toHaveBeenCalled();
      await view.unmount();
    },
  );

  it('uses the first workspace value when the param is an array', async () => {
    mockedParams.mockReturnValue({ workspace: ['ai', 'extra'] });
    mockedCanGoBack.mockReturnValue(true);
    const view = await renderHook(() => useThreadBack(buildParams()));
    await act(async () => view.result.current.leaveThread());
    expect(router.navigate).toHaveBeenCalledWith('/(shell)/chat?workspace=ai');
    await view.unmount();
  });
});

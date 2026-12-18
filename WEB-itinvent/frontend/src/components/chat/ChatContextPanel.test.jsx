import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ChatContextPanel from './ChatContextPanel';
import chatConversationDetailsAPI from '../../api/chatConversationDetails';
import { findAddressBookEntryForChatUser } from '../../lib/addressBookChat';
import { clearSWRCache } from '../../lib/swrCache';

const chatApiMock = vi.hoisted(() => ({
  getConversationAssetsSummary: vi.fn(),
  getConversationAttachments: vi.fn(),
  createGroupInvite: vi.fn(),
  getGroupActivity: vi.fn(),
  getUsers: vi.fn(async () => ({ items: [] })),
}));

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    chatAPI: chatApiMock,
  };
});

vi.mock('../../lib/addressBookChat', () => ({
  findAddressBookEntryForChatUser: vi.fn(async () => null),
  pickAddressBookWorkplace: vi.fn((entry) => entry || null),
}));

const theme = createTheme();
const ui = {
  borderSoft: 'rgba(148,163,184,0.2)',
  panelBg: '#0f172a',
  pageBg: '#020617',
  textSecondary: '#94a3b8',
};

const groupConversation = {
  id: 'conv-1',
  title: 'Маркетинг',
  kind: 'group',
  member_count: 2,
  is_pinned: false,
  is_muted: false,
  is_archived: false,
  last_message_at: '2026-03-25T10:00:00Z',
  updated_at: '2026-03-25T10:00:00Z',
  members: [
    {
      user: {
        id: 1,
        full_name: 'Иван Петров',
        username: 'ivan.petrov',
        department: 'ИТ',
        job_title: 'Системный администратор',
        city: 'Тюмень',
        corporate_email: 'ivan.petrov@zsgp.ru',
        corporate_phone: '+7 (3452) 12-34-56',
        work_profile_source: 'zup',
        presence: { is_online: true, status_text: 'В сети' },
      },
    },
    {
      user: {
        id: 2,
        full_name: 'Мария Соколова',
        username: 'm.sokolova',
        presence: { is_online: false, status_text: 'Была недавно' },
      },
    },
  ],
};

const directConversation = {
  id: 'conv-2',
  title: 'Андрей',
  kind: 'direct',
  member_count: 2,
  is_pinned: true,
  is_muted: true,
  is_archived: false,
  last_message_at: '2026-03-25T12:30:00Z',
  updated_at: '2026-03-25T12:30:00Z',
  direct_peer: {
    id: 42,
    full_name: 'Андрей Петров',
    username: 'andrey.petrov',
    role: 'operator',
    department: 'Проектный офис',
    job_title: 'Руководитель проекта',
    city: 'Москва',
    corporate_email: 'andrey.petrov@zsgp.ru',
    corporate_phone: '+7 (495) 123-45-67',
    work_profile_source: 'zup',
    presence: { is_online: false, status_text: 'Был(а) недавно' },
  },
  members: [],
};

const taskConversation = {
  id: 'conv-task-1',
  title: 'Согласование макета',
  kind: 'task',
  task_id: 'task-42',
  member_count: 3,
  is_pinned: false,
  is_muted: false,
  is_archived: false,
  members: [],
};

const largeGroupConversation = {
  ...groupConversation,
  id: 'conv-large',
  member_count: 10,
  members: Array.from({ length: 10 }, (_, index) => ({
    user: {
      id: index + 1,
      full_name: `Person ${String(index + 1).padStart(2, '0')}`,
      username: `person.${String(index + 1).padStart(2, '0')}`,
      presence: { is_online: index % 2 === 0, status_text: index % 2 === 0 ? 'Online' : 'Offline' },
    },
  })),
};

const renderWithTheme = (props) => render(
  <ThemeProvider theme={theme}>
    <ChatContextPanel {...props} />
  </ThemeProvider>,
);

const buildProps = (overrides = {}) => ({
  theme,
  ui,
  activeConversation: groupConversation,
  conversationHeaderSubtitle: '2 участника • 1 онлайн',
  socketStatus: 'connected',
  messages: [],
  open: true,
  onToggleOpen: vi.fn(),
  onOpenSearch: vi.fn(),
  onOpenShare: vi.fn(),
  onOpenFilePicker: vi.fn(),
  onUpdateConversationSettings: vi.fn(),
  onSetGroupMemberRestriction: vi.fn(),
  settingsUpdating: false,
  onOpenAttachmentPreview: vi.fn(),
  onOpenTask: vi.fn(),
  ...overrides,
});

const selectMediaTab = () => fireEvent.click(screen.getByRole('button', { name: /^Медиа/ }));

const expectMembersTabActive = () => {
  expect(screen.getByRole('button', { name: /^Участники/ })).toHaveAttribute('aria-pressed', 'true');
};

const openSettings = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Настройки группы' }));
  return within(await screen.findByRole('dialog', { name: 'Настройки группы' }));
};

const clickGroupAction = async (name) => fireEvent.click((await openSettings()).getByRole('button', { name }));

describe('ChatContextPanel', () => {
  beforeEach(() => {
    clearSWRCache();
    chatApiMock.getConversationAssetsSummary.mockReset();
    chatApiMock.getConversationAttachments.mockReset();
    findAddressBookEntryForChatUser.mockClear();
    findAddressBookEntryForChatUser.mockResolvedValue(null);
    chatApiMock.getConversationAssetsSummary.mockResolvedValue({
      photos_count: 1,
      videos_count: 0,
      files_count: 2,
      audio_count: 0,
      shared_tasks_count: 3,
      recent_photos: [],
      recent_videos: [],
      recent_files: [],
      recent_audio: [],
    });
    chatApiMock.getConversationAttachments.mockResolvedValue({
      items: [
        {
          id: 'att-1',
          message_id: 'msg-1',
          kind: 'image',
          file_name: 'photo.png',
          mime_type: 'image/png',
          file_size: 1024,
          created_at: '2026-03-25T10:00:00Z',
        },
      ],
      has_more: false,
      next_before_attachment_id: null,
    });
  });

  it('keeps newer moderation counters when an old profile request finishes after settings', async () => {
    let finish;
    const slow = new Promise(resolve => { finish = resolve; });
    const reports = vi.spyOn(chatConversationDetailsAPI, 'listMessageReports').mockReturnValueOnce(slow).mockResolvedValue({ open_count: 7 });
    const joins = vi.spyOn(chatConversationDetailsAPI, 'listJoinRequests').mockResolvedValue({ open_count: 0 });
    try {
      const props = buildProps({ currentUser: { id: 1 }, activeConversation: { ...groupConversation, viewer_member_role: 'owner' } });
      const view = renderWithTheme(props);
      await waitFor(() => expect(reports).toHaveBeenCalledTimes(1));
      const settings = await openSettings();
      expect(await settings.findByText('7')).toBeInTheDocument();
      finish({ open_count: 91 });
      await slow;
      view.unmount();
      renderWithTheme(props);
      expect(await screen.findByText('7')).toBeInTheDocument();
      expect(reports).toHaveBeenCalledTimes(2);
      expect(joins).toHaveBeenCalledTimes(2);
    } finally {
      reports.mockRestore();
      joins.mockRestore();
    }
  });


  it('keeps group media loaded for text, refreshes on files with stale detail and on reconnect', async () => {
    const text = { id: 'plain', kind: 'text', body: 'hello', attachments: [] };
    const props = buildProps({ currentUser: { id: 2 }, messages: [text] });
    const view = renderWithTheme(props);
    selectMediaTab();
    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenCalledTimes(2));
    const update = messages => view.rerender(
      <ThemeProvider theme={theme}>
        <ChatContextPanel {...props} activeConversation={{ ...groupConversation, last_message_at: '2026-03-25T11:00:00Z' }} messages={messages} />
      </ThemeProvider>,
    );
    const texts = [text, { ...text, id: 'another' }];
    update(texts);
    expect(chatApiMock.getConversationAttachments).toHaveBeenCalledTimes(2);
    expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledTimes(1);
    update([...texts, { id: 'new', attachments: [{ id: 'image2', kind: 'image' }] }]);
    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledTimes(2));
    fireEvent(window, new CustomEvent('chat-ws-status', { detail: { status: 'connected' } }));
    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenCalledTimes(6));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledTimes(3));
  });

  it.each([
    ['личном чате', directConversation, false, { is_muted: false }],
    ['беседе', groupConversation, true, { is_muted: true }],
    ['диалоге задачи', taskConversation, true, { is_muted: true }],
  ])('переключает уведомления прямо в %s', async (_, activeConversation, initiallyChecked, expectedUpdate) => {
    const onUpdateConversationSettings = vi.fn();

    renderWithTheme(buildProps({
      activeConversation,
      onUpdateConversationSettings,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith(activeConversation.id));
    const toggle = screen.getByRole('checkbox', { name: 'Уведомления для этого чата' });

    expect(toggle).toHaveProperty('checked', initiallyChecked);
    fireEvent.click(toggle);
    if (initiallyChecked) {
      // Turning notifications off asks for a duration first; «Навсегда» keeps the old payload.
      expect(onUpdateConversationSettings).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Навсегда' }));
    }
    expect(onUpdateConversationSettings).toHaveBeenCalledWith(expectedUpdate);
  });

  it('lets the owner close and reopen a group for messages', async () => {
    const onUpdateGroupProfile = vi.fn().mockResolvedValue({});
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const ownerGroup = {
      ...groupConversation,
      members: groupConversation.members.map((member, index) => (
        index === 0 ? { ...member, member_role: 'owner' } : member
      )),
    };
    const { unmount } = renderWithTheme(buildProps({
      activeConversation: ownerGroup,
      currentUser: { id: 1 },
      onUpdateGroupProfile,
    }));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalled());

    await clickGroupAction('Закрыть группу');
    await waitFor(() => expect(onUpdateGroupProfile).toHaveBeenCalledWith({ posting_policy: 'closed' }));
    unmount();

    renderWithTheme(buildProps({
      activeConversation: { ...ownerGroup, posting_policy: 'closed' },
      currentUser: { id: 1 },
      onUpdateGroupProfile,
    }));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalled());
    // A closed group keeps posting rules read-only and offers reopening instead.
    const closedSettings = await openSettings();
    expect(closedSettings.queryByRole('button', { name: 'Отправка сообщений' })).not.toBeInTheDocument();
    fireEvent.click(closedSettings.getByRole('button', { name: 'Открыть группу' }));
    await waitFor(() => expect(onUpdateGroupProfile).toHaveBeenLastCalledWith({ posting_policy: 'all' }));
  });

  it('lets only the owner switch posting to managers only', async () => {
    const onUpdateGroupProfile = vi.fn().mockResolvedValue({});
    const ownerGroup = {
      ...groupConversation,
      members: groupConversation.members.map((member, index) => (
        index === 0 ? { ...member, member_role: 'owner' } : member
      )),
    };
    renderWithTheme(buildProps({
      activeConversation: ownerGroup,
      currentUser: { id: 1 },
      onUpdateGroupProfile,
    }));

    const settings = await openSettings();
    expect(settings.getByRole('button', { name: 'Отправка сообщений' })).toHaveAccessibleDescription('Все участники');
    fireEvent.click(settings.getByRole('button', { name: 'Отправка сообщений' }));

    await waitFor(() => expect(onUpdateGroupProfile).toHaveBeenCalledWith({ posting_policy: 'managers' }));
  });

  it.each([false, true])('shares role settings and add across mobile=%s', async (mobileScreen) => {
    const activeConversation = { ...groupConversation, viewer_member_role: 'moderator' };
    renderWithTheme(buildProps({ activeConversation, mobileScreen, currentUser: { id: 1 } }));
    expect(screen.queryByRole('button', { name: 'Закрыть группу' })).not.toBeInTheDocument();
    const settings = await openSettings();
    expect(settings.getByText('Только владелец')).toBeInTheDocument();
    expect(settings.getByRole('button', { name: 'Журнал действий' })).toBeInTheDocument();
    expect(settings.queryByRole('button', { name: 'Закрыть группу' })).not.toBeInTheDocument();
    fireEvent.click(settings.getByRole('button', { name: 'Закрыть настройки' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Настройки группы' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Добавить' }));
    expect(await screen.findByRole('dialog', { name: 'Добавить участников' })).toBeInTheDocument();
  });

  it('shows a member rules only and keeps the desktop more menu working', async () => {
    renderWithTheme(buildProps({ currentUser: { id: 1 } }));
    expect(screen.queryByRole('button', { name: 'Добавить' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ещё' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Закрепить чат' }));
    const settings = await openSettings();
    expect(settings.getByText('Только владелец')).toBeInTheDocument();
    expect(settings.queryByRole('button', { name: 'Журнал действий' })).not.toBeInTheDocument();
    expect(settings.queryByRole('button', { name: 'Отправка сообщений' })).not.toBeInTheDocument();
  });

  it('creates an invite link for a manager and copies it', async () => {
    chatApiMock.createGroupInvite.mockResolvedValue({ token: 'secret-token', expires_at: '2026-10-20T00:00:00Z' });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const ownerGroup = {
      ...groupConversation,
      members: groupConversation.members.map((member, index) => (
        index === 0 ? { ...member, member_role: 'owner' } : member
      )),
    };
    renderWithTheme(buildProps({ activeConversation: ownerGroup, currentUser: { id: 1 } }));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalled());

    await clickGroupAction('Ссылка-приглашение');

    await waitFor(() => expect(chatApiMock.createGroupInvite).toHaveBeenCalledWith('conv-1'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/chat?join=secret-token')));
  });

  it('shows the action journal to a group manager', async () => {
    chatApiMock.getGroupActivity.mockResolvedValue({
      items: [{
        id: 'a1', action: 'role_changed', actor_user_id: 1, actor_name: 'Alice Owner',
        target_user_id: 2, target_name: 'Bob Member', details: { role: 'moderator' },
        created_at: '2026-10-13T08:00:00Z',
      }],
    });
    const ownerGroup = {
      ...groupConversation,
      members: groupConversation.members.map((member, index) => (
        index === 0 ? { ...member, member_role: 'owner' } : member
      )),
    };
    renderWithTheme(buildProps({ activeConversation: ownerGroup, currentUser: { id: 1 } }));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalled());

    await clickGroupAction('Журнал действий');

    await waitFor(() => expect(chatApiMock.getGroupActivity).toHaveBeenCalledWith('conv-1'));
    expect(await screen.findByText(/изменил\(а\) роль: Bob Member \(модератор\)/)).toBeInTheDocument();
  });

  it('mutes a chat for a chosen time with muted_until', async () => {
    const onUpdateConversationSettings = vi.fn();
    renderWithTheme(buildProps({ activeConversation: groupConversation, onUpdateConversationSettings }));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalled());

    const before = Date.now();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Уведомления для этого чата' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'На 8 часов' }));

    expect(onUpdateConversationSettings).toHaveBeenCalledTimes(1);
    const payload = onUpdateConversationSettings.mock.calls[0][0];
    expect(payload).not.toHaveProperty('is_muted');
    const deadline = Date.parse(payload.muted_until);
    expect(deadline - before).toBeGreaterThanOrEqual(8 * 3600 * 1000 - 1000);
    expect(deadline - before).toBeLessThan(8 * 3600 * 1000 + 60000);
  });

  it('loads media browser data and opens image preview', async () => {
    const onOpenAttachmentPreview = vi.fn();

    renderWithTheme(buildProps({ onOpenAttachmentPreview }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    expect(chatApiMock.getConversationAttachments).not.toHaveBeenCalled();
    selectMediaTab();
    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenCalledWith('conv-1', {
      kind: 'image',
      limit: 12,
      before_attachment_id: undefined,
    }));

    fireEvent.click(screen.getByAltText('photo.png'));
    expect(onOpenAttachmentPreview).toHaveBeenCalledWith('msg-1', expect.objectContaining({ id: 'att-1' }));
    expect(screen.getAllByText(/Медиа/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Показать ещё вложения' })).not.toBeInTheDocument();
  });

  it('loads photos and videos together in the media grid with a duration badge', async () => {
    chatApiMock.getConversationAssetsSummary.mockResolvedValueOnce({
      photos_count: 1,
      videos_count: 1,
      files_count: 0,
      audio_count: 0,
      shared_tasks_count: 0,
      recent_photos: [],
      recent_videos: [],
      recent_files: [],
      recent_audio: [],
    });
    chatApiMock.getConversationAttachments.mockImplementation((id, params) => {
      if (params?.kind === 'video') {
        return Promise.resolve({
          items: [
            {
              id: 'att-video-1',
              message_id: 'msg-video-1',
              kind: 'video',
              file_name: 'clip.mp4',
              mime_type: 'video/mp4',
              file_size: 4096,
              duration_seconds: 83,
              created_at: '2026-03-25T11:00:00Z',
              variant_urls: {
                poster: '/api/v1/chat/messages/msg-video-1/attachments/att-video-1/file?inline=1&variant=poster',
              },
            },
          ],
          has_more: false,
          next_before_attachment_id: null,
        });
      }
      return Promise.resolve({
        items: [
          {
            id: 'att-image-1',
            message_id: 'msg-image-1',
            kind: 'image',
            file_name: 'photo.png',
            mime_type: 'image/png',
            file_size: 1024,
            created_at: '2026-03-25T10:00:00Z',
          },
        ],
        has_more: false,
        next_before_attachment_id: null,
      });
    });

    renderWithTheme(buildProps());

    expect(chatApiMock.getConversationAttachments).not.toHaveBeenCalled();
    selectMediaTab();
    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenCalledWith('conv-1', {
      kind: 'video',
      limit: 12,
      before_attachment_id: undefined,
    }));

    expect(await screen.findByRole('img', { name: /clip\.mp4/i })).toBeInTheDocument();
    expect(screen.getByAltText('photo.png')).toBeInTheDocument();
    // Бейдж длительности видео вместо подписи «Видео»
    expect(screen.getByText('1:23')).toBeInTheDocument();
    // Подвкладок «Фото»/«Видео» больше нет
    expect(screen.queryByRole('button', { name: /^Фото/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Видео/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Показать ещё вложения' })).not.toBeInTheDocument();
  });

  it('renders direct chat info, opens shared task rows and does not show group participant toggle', async () => {
    const onOpenTask = vi.fn();
    chatApiMock.getConversationAssetsSummary.mockResolvedValueOnce({
      photos_count: 0,
      files_count: 0,
      audio_count: 0,
      shared_tasks_count: 1,
      recent_photos: [],
      recent_files: [],
      recent_audio: [],
    });

    renderWithTheme(buildProps({
      activeConversation: directConversation,
      conversationHeaderSubtitle: 'Был(а) недавно',
      messages: [
        {
          id: 'msg-task-1',
          kind: 'task_share',
          created_at: '2026-03-25T12:00:00Z',
          task_preview: {
            id: 'task-7',
            title: 'Согласовать макет',
            status: 'review',
            priority: 'high',
            assignee_full_name: 'Мария Соколова',
            due_at: '2026-03-28T09:00:00Z',
          },
        },
      ],
      onOpenTask,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-2'));
    expect(screen.getByText('Корпоративная почта')).toBeInTheDocument();
    expect(screen.getByText('andrey.petrov@zsgp.ru')).toBeInTheDocument();
    expect(screen.getByText('Корпоративный телефон')).toBeInTheDocument();
    expect(screen.getByText('+7 (495) 123-45-67')).toBeInTheDocument();
    expect(screen.getByText('Руководитель проекта')).toBeInTheDocument();
    expect(screen.getByText('Проектный офис')).toBeInTheDocument();
    expect(screen.getByText('Москва')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Показать всех/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Открыть карточку Андрей Петров' }));
    const profileDialog = screen.getByRole('dialog', { name: 'Карточка сотрудника' });
    expect(within(profileDialog).getByText('Руководитель проекта')).toBeInTheDocument();
    expect(within(profileDialog).getByText('Проектный офис')).toBeInTheDocument();
    expect(within(profileDialog).getByText('Москва')).toBeInTheDocument();
    expect(within(profileDialog).getByText('andrey.petrov@zsgp.ru')).toBeInTheDocument();
    expect(within(profileDialog).getByText('+7 (495) 123-45-67')).toBeInTheDocument();
    expect(within(profileDialog).queryByText('Учётная запись')).not.toBeInTheDocument();
    expect(within(profileDialog).queryByText('Источник данных')).not.toBeInTheDocument();
    expect(within(profileDialog).queryByText('1С:ЗУП')).not.toBeInTheDocument();
    fireEvent.click(within(profileDialog).getByRole('button', { name: 'Закрыть карточку сотрудника' }));

    fireEvent.click(screen.getByText(/^Задачи/));
    fireEvent.click(screen.getByText(/Согласовать макет/i));
    expect(onOpenTask).toHaveBeenCalledWith('task-7');
  });

  it('shows office address and room from the address book for a direct peer', async () => {
    findAddressBookEntryForChatUser.mockResolvedValue({
      full_name: 'Андрей Петров',
      office_address: 'ул. Ленина, 10',
      office_room: '204',
    });

    renderWithTheme(buildProps({
      activeConversation: directConversation,
      conversationHeaderSubtitle: 'Был(а) недавно',
    }));

    expect(await screen.findByText('Адрес офиса')).toBeInTheDocument();
    expect(screen.getByText('ул. Ленина, 10')).toBeInTheDocument();
    expect(screen.getByText('Кабинет')).toBeInTheDocument();
    expect(screen.getByText('204')).toBeInTheDocument();
    await waitFor(() => expect(findAddressBookEntryForChatUser).toHaveBeenCalledWith(expect.objectContaining({ id: 42 })));
  });

  it('copies the corporate phone and email to the clipboard on click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = window.navigator.clipboard;
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    try {
      renderWithTheme(buildProps({
        activeConversation: directConversation,
        conversationHeaderSubtitle: 'Был(а) недавно',
      }));

      await screen.findByText('+7 (495) 123-45-67');
      fireEvent.click(screen.getByText('+7 (495) 123-45-67'));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('+7 (495) 123-45-67'));
      expect(await screen.findByText('Скопировано')).toBeInTheDocument();

      fireEvent.click(screen.getByText('andrey.petrov@zsgp.ru'));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('andrey.petrov@zsgp.ru'));
    } finally {
      Object.defineProperty(window.navigator, 'clipboard', {
        value: originalClipboard,
        configurable: true,
      });
    }
  });

  it('loads the next media page automatically when the panel is scrolled to the bottom', async () => {
    const photoItem = (id) => ({
      id,
      message_id: `msg-${id}`,
      kind: 'image',
      file_name: `${id}.jpg`,
      mime_type: 'image/jpeg',
      file_size: 1024,
      created_at: '2026-03-25T10:00:00Z',
    });
    chatApiMock.getConversationAttachments.mockImplementation((id, params) => {
      if (params?.kind === 'video') {
        return Promise.resolve({ items: [], has_more: false, next_before_attachment_id: null });
      }
      if (params?.before_attachment_id === 'one') {
        return Promise.resolve({ items: [photoItem('two')], has_more: false, next_before_attachment_id: null });
      }
      return Promise.resolve({ items: [photoItem('one')], has_more: true, next_before_attachment_id: 'one' });
    });

    renderWithTheme(buildProps());

    expect(chatApiMock.getConversationAttachments).not.toHaveBeenCalled();
    selectMediaTab();
    expect(await screen.findByRole('button', { name: 'Открыть one.jpg' })).toBeInTheDocument();
    fireEvent.scroll(screen.getByTestId('chat-info-scroll'));
    expect(await screen.findByRole('button', { name: 'Открыть two.jpg' })).toBeInTheDocument();
    expect(chatApiMock.getConversationAttachments).toHaveBeenLastCalledWith('conv-1', {
      kind: 'image',
      limit: 12,
      before_attachment_id: 'one',
    });
    expect(screen.queryByRole('button', { name: 'Показать ещё вложения' })).not.toBeInTheDocument();
  });

  it('shows collapsed rail and restores open action', async () => {
    renderWithTheme(buildProps({ open: false }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /Открыть контекст чата/i })).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('opens an embedded profile panel after starting closed without crashing', async () => {
    const { rerender } = renderWithTheme(buildProps({ embedded: true, open: false }));

    expect(screen.queryByText('Информация')).not.toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatContextPanel
          {...buildProps({
            embedded: true,
            open: true,
          })}
        />
      </ThemeProvider>,
    );

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    expect(screen.getByRole('heading', { name: 'Маркетинг' })).toBeInTheDocument();
    expectMembersTabActive();
  });

  it('renders the mobile full-screen profile layout for chat info', async () => {
    renderWithTheme(buildProps({
      activeConversation: directConversation,
      conversationHeaderSubtitle: 'Был(а) недавно',
      mobileScreen: true,
      embedded: true,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-2'));
    expect(screen.getByLabelText('Закрыть информацию')).toBeInTheDocument();
    expect(screen.getByText('Информация')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Уведомления для этого чата' })).not.toBeChecked();
    expect(screen.getByText('Выключены, кроме личных упоминаний')).toBeInTheDocument();
    expect(screen.getByText(/Медиа/)).toBeInTheDocument();
    expect(screen.getByText('Файлы')).toBeInTheDocument();
    expect(screen.getByText('Ссылки')).toBeInTheDocument();
    expect(screen.getByText('Голосовые')).toBeInTheDocument();
    expect(screen.getByText('Задачи')).toBeInTheDocument();
  });

  it('keeps the mobile files tab open when the conversation has no files', async () => {
    chatApiMock.getConversationAssetsSummary.mockResolvedValueOnce({
      photos_count: 0,
      files_count: 0,
      audio_count: 0,
      shared_tasks_count: 0,
      recent_photos: [],
      recent_files: [],
      recent_audio: [],
    });
    chatApiMock.getConversationAttachments
      .mockResolvedValueOnce({
        items: [],
        has_more: false,
        next_before_attachment_id: null,
      })
      .mockResolvedValueOnce({
        items: [],
        has_more: false,
        next_before_attachment_id: null,
      });

    renderWithTheme(buildProps({
      activeConversation: directConversation,
      conversationHeaderSubtitle: 'Был(а) недавно',
      mobileScreen: true,
      embedded: true,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-2'));

    fireEvent.click(within(screen.getByTestId('chat-context-mobile-tabs')).getAllByRole('button')[1]);

    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenLastCalledWith('conv-2', {
      kind: 'file',
      limit: 12,
      before_attachment_id: undefined,
    }));
    expect(screen.getByTestId('chat-context-mobile-tab-content').textContent?.trim().length).toBeGreaterThan(0);
  });

  it('expands the full participant list and resets it after conversation change', async () => {
    const { rerender } = renderWithTheme(buildProps({
      activeConversation: largeGroupConversation,
      conversationHeaderSubtitle: '10 participants',
      mobileScreen: true,
      embedded: true,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-large'));
    expectMembersTabActive();
    expect(screen.getByText('Person 01')).toBeInTheDocument();
    expect(screen.queryByText('Person 10')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Показать всех/i }));
    expect(screen.getByText('Person 10')).toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatContextPanel
          {...buildProps({
            activeConversation: {
              ...largeGroupConversation,
              id: 'conv-large-2',
              title: 'Another Team',
            },
            conversationHeaderSubtitle: '10 participants',
            mobileScreen: true,
            embedded: true,
          })}
        />
      </ThemeProvider>,
    );

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-large-2'));
    expectMembersTabActive();
    expect(screen.queryByText('Person 10')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Показать всех/i })).toBeInTheDocument();
  });

  it('opens a group participant card with workplace context', async () => {
    renderWithTheme(buildProps());

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    expectMembersTabActive();
    fireEvent.click(screen.getByRole('button', { name: 'Открыть карточку Иван Петров' }));

    const dialog = screen.getByRole('dialog', { name: 'Карточка участника' });
    expect(within(dialog).getByText('Иван Петров')).toBeInTheDocument();
    expect(within(dialog).getByText('Системный администратор')).toBeInTheDocument();
    expect(within(dialog).getByText('ИТ')).toBeInTheDocument();
    expect(within(dialog).getByText('Тюмень')).toBeInTheDocument();
    expect(within(dialog).getByText('ivan.petrov@zsgp.ru')).toBeInTheDocument();
    expect(within(dialog).getByText('+7 (3452) 12-34-56')).toBeInTheDocument();
    expect(within(dialog).queryByText('Учётная запись')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Источник данных')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('1С:ЗУП')).not.toBeInTheDocument();
  });

  it('switches mobile profile sections with horizontal swipes', async () => {
    chatApiMock.getConversationAttachments.mockImplementation((id, params) => {
      if (params?.kind === 'image') {
        return Promise.resolve({
          items: [
            {
              id: 'att-1',
              message_id: 'msg-1',
              kind: 'image',
              file_name: 'photo.png',
              mime_type: 'image/png',
              file_size: 1024,
              created_at: '2026-03-25T10:00:00Z',
            },
          ],
          has_more: false,
          next_before_attachment_id: null,
        });
      }
      if (params?.kind === 'file') {
        return Promise.resolve({
          items: [
            {
              id: 'att-2',
              message_id: 'msg-2',
              kind: 'file',
              file_name: 'report.pdf',
              mime_type: 'application/pdf',
              file_size: 4096,
              created_at: '2026-03-25T11:00:00Z',
            },
          ],
          has_more: false,
          next_before_attachment_id: null,
        });
      }
      return Promise.resolve({ items: [], has_more: false, next_before_attachment_id: null });
    });

    renderWithTheme(buildProps({
      activeConversation: directConversation,
      conversationHeaderSubtitle: 'Был(а) недавно',
      mobileScreen: true,
      embedded: true,
    }));

    const content = await screen.findByTestId('chat-context-mobile-tab-content');

    fireEvent.touchStart(content, { changedTouches: [{ clientX: 240, clientY: 160 }] });
    fireEvent.touchEnd(content, { changedTouches: [{ clientX: 120, clientY: 168 }] });

    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenLastCalledWith('conv-2', {
      kind: 'file',
      limit: 12,
      before_attachment_id: undefined,
    }));
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
  });

  it('extracts links from chat messages and exposes them in the links section', async () => {
    chatApiMock.getConversationAssetsSummary.mockResolvedValueOnce({
      photos_count: 0,
      videos_count: 0,
      files_count: 0,
      audio_count: 0,
      shared_tasks_count: 0,
      recent_photos: [],
      recent_videos: [],
      recent_files: [],
      recent_audio: [],
    });

    renderWithTheme(buildProps({
      messages: [
        {
          id: 'msg-link-1',
          kind: 'text',
          body: 'Нужная ссылка https://example.com/docs/spec',
          created_at: '2026-03-25T13:00:00Z',
        },
      ],
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Другие разделы' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Ссылки/i }));
    const link = await screen.findByRole('link', { name: /example\.com\/docs\/spec/i });
    expect(link).toHaveAttribute('href', 'https://example.com/docs/spec');
    expect(screen.getAllByText('Ссылки').length).toBeGreaterThan(0);
  });

  it('opens a group participant card from the unified mobile profile', async () => {
    renderWithTheme(buildProps({
      mobileScreen: true,
      embedded: true,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    expectMembersTabActive();
    fireEvent.click(screen.getByRole('button', { name: 'Открыть карточку Иван Петров' }));

    const dialog = screen.getByRole('dialog', { name: 'Карточка участника' });
    expect(within(dialog).getByText('ivan.petrov@zsgp.ru')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Закрыть карточку участника' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть карточку участника' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Карточка участника' })).not.toBeInTheDocument());
  });

  it('applies the online filter and participant search before the first-eight collapse', async () => {
    renderWithTheme(buildProps({
      activeConversation: largeGroupConversation,
      conversationHeaderSubtitle: '10 participants',
      mobileScreen: true,
      embedded: true,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-large'));
    expectMembersTabActive();
    expect(screen.queryByText('Person 09')).not.toBeInTheDocument();
    expect(screen.queryByText('Person 10')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'В сети' }));
    expect(screen.getByRole('button', { name: 'В сети' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Person 09')).toBeInTheDocument();
    expect(screen.queryByText('Person 10')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Найти участника'), { target: { value: 'person.10' } });
    expect(screen.getByRole('status')).toHaveTextContent('Участники не найдены');
    expect(screen.queryByText('Person 10')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'В сети' }));
    expect(screen.getByText('Person 10')).toBeInTheDocument();
    expect(screen.queryByText('Person 09')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Очистить поиск' }));
    expect(screen.queryByText('Person 09')).not.toBeInTheDocument();
    expect(screen.queryByText('Person 10')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Показать всех/i }));
    expect(screen.getByText('Person 09')).toBeInTheDocument();
    expect(screen.getByText('Person 10')).toBeInTheDocument();
  });

  it('swipes from the default members section to group media without eager media loading', async () => {
    chatApiMock.getConversationAttachments.mockImplementation((id, params) => {
      if (params?.kind === 'image') {
        return Promise.resolve({
          items: [{
            id: 'att-group-image',
            message_id: 'msg-group-image',
            kind: 'image',
            file_name: 'group-photo.png',
            mime_type: 'image/png',
            file_size: 1024,
            created_at: '2026-03-25T10:00:00Z',
          }],
          has_more: false,
          next_before_attachment_id: null,
        });
      }
      return Promise.resolve({ items: [], has_more: false, next_before_attachment_id: null });
    });

    renderWithTheme(buildProps({
      mobileScreen: true,
      embedded: true,
    }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    expectMembersTabActive();
    expect(chatApiMock.getConversationAttachments).not.toHaveBeenCalled();

    const content = screen.getByTestId('chat-context-mobile-tab-content');
    fireEvent.touchStart(content, { changedTouches: [{ clientX: 240, clientY: 160 }] });
    fireEvent.touchEnd(content, { changedTouches: [{ clientX: 120, clientY: 168 }] });

    await waitFor(() => expect(chatApiMock.getConversationAttachments).toHaveBeenCalledWith('conv-1', {
      kind: 'image',
      limit: 12,
      before_attachment_id: undefined,
    }));
    expect(screen.getByRole('button', { name: /^Медиа/ })).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByAltText('group-photo.png')).toBeInTheDocument();
  });

  it('shows owner-only member actions to the owner', async () => {
    const ownerGroup = {
      ...groupConversation,
      members: groupConversation.members.map((member, index) => ({
        ...member,
        member_role: index === 0 ? 'owner' : 'member',
      })),
    };
    renderWithTheme(buildProps({ activeConversation: ownerGroup, currentUser: { id: 1 } }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Действия участника Мария Соколова' }));
    expect(await screen.findByRole('menuitem', { name: 'Назначить модератором' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Передать владение' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Ограничить отправку' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Исключить из группы' })).toBeInTheDocument();
  });

  it('hides owner-only actions from moderators and all actions from plain members', async () => {
    const moderatorGroup = {
      ...groupConversation,
      members: groupConversation.members.map((member, index) => ({
        ...member,
        member_role: index === 0 ? 'moderator' : 'member',
      })),
    };
    const { unmount } = renderWithTheme(buildProps({ activeConversation: moderatorGroup, currentUser: { id: 1 } }));

    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Действия участника Мария Соколова' }));
    expect(await screen.findByRole('menuitem', { name: 'Ограничить отправку' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Исключить из группы' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Назначить модератором' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Передать владение' })).not.toBeInTheDocument();
    unmount();

    const memberGroup = {
      ...groupConversation,
      members: groupConversation.members.map((member) => ({ ...member, member_role: 'member' })),
    };
    renderWithTheme(buildProps({ activeConversation: memberGroup, currentUser: { id: 1 } }));
    await waitFor(() => expect(chatApiMock.getConversationAssetsSummary).toHaveBeenCalledWith('conv-1'));
    expect(screen.queryByRole('button', { name: 'Действия участника Мария Соколова' })).not.toBeInTheDocument();
  });

});

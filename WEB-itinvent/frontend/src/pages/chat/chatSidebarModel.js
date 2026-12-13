import {
  buildFolderUnreadCounts,
  filterSidebarConversationsByFolder,
} from '../../components/chat/chatFolderUtils';

export { isRegularSidebarConversation } from '../../components/chat/chatFolderUtils';

export const buildConversationFilterCounts = (conversations) => (
  buildFolderUnreadCounts(conversations, [], {})
);

export const filterSidebarConversations = (conversations, conversationFilter, conversationIdsByFolder = {}) => {
  const folderKey = conversationFilter === 'direct' ? 'personal' : String(conversationFilter || 'personal');
  return filterSidebarConversationsByFolder(conversations, folderKey, conversationIdsByFolder);
};

import useChatSidebarSection from './useChatSidebarSection';
import useChatThreadSection from './useChatThreadSection';
import useChatPageDialogsLayerProps from './useChatPageDialogsLayerProps';

export default function useChatPageLayoutInputs(ctx, assistantConversationId, requestedMessageId) {
  const sidebarPane = useChatSidebarSection(ctx);
  const { threadPane, desktopRightPanelContent } = useChatThreadSection(ctx, assistantConversationId, requestedMessageId);
  const chatPageDialogsLayerProps = useChatPageDialogsLayerProps(ctx);

  return {
    sidebarPane,
    threadPane,
    desktopRightPanelContent,
    chatPageDialogsLayerProps,
  };
}

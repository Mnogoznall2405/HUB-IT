import ChatDialogs from '../../components/chat/ChatDialogs';
import useChatPageDialogsLayerProps from './useChatPageDialogsLayerProps';

export { ChatDialogs };

export default function ChatPageDialogsSection({ source, onCreateMessageTask }) {
  const dialogProps = useChatPageDialogsLayerProps(source);
  return <ChatDialogs {...dialogProps} onCreateMessageTask={onCreateMessageTask} />;
}

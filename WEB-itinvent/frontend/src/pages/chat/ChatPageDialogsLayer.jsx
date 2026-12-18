import lazyChatSurface from '../../components/chat/lazyChatSurface';
import { loadChatDialogsModule } from './useChatDialogsController';

const LazyChatDialogs = lazyChatSurface(loadChatDialogsModule, { inline: true });

export default function ChatPageDialogsLayer({ open = false, ...dialogProps }) {
  if (!open) return null;

  return <LazyChatDialogs {...dialogProps} />;
}

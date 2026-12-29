import { Box } from '@mui/material';
import AiPersonalMemoryManager from '../../../components/chat/AiPersonalMemoryManager';
import useAiPersonalMemory from '../../../components/chat/useAiPersonalMemory';
import { personalPanelsSx } from '../shared/personalLayout';
import SectionCard from '../shared/SectionCard';

// AG: the user's own AI settings. The personal memory is managed here as in ChatGPT
// (switch, list of remembered facts, delete one, clear all); the same block is in the
// conversation panel.
export default function AiAssistantSettingsTab() {
  const memory = useAiPersonalMemory({ available: true });
  return (
    <Box sx={personalPanelsSx}>
      <SectionCard
        title="Личная память ассистента"
        description="Если ассистент использовал сохранённые факты, под ответом появится пометка «Учтена личная память»."
      >
        <AiPersonalMemoryManager memory={memory} available settings />
      </SectionCard>
    </Box>
  );
}

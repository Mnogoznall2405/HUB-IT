import { useMemo } from 'react';
import { MenuItem, Stack, TextField } from '@mui/material';

import useChatPanelMembers from './useChatPanelMembers';
import { EMPTY_SEARCH_FILTERS } from './useChatMessageSearch';

// В групповых чатах поиск можно сузить до одного автора; в личных диалогах панель пуста и не показывается.
export function isMultiUserConversation(conversation) {
  return conversation?.kind === 'group' || conversation?.kind === 'task';
}

export default function ChatSearchFilters({ conversation, open, filters = EMPTY_SEARCH_FILTERS, onChange }) {
  const memberDetails = useChatPanelMembers(conversation, open);

  const people = useMemo(() => {
    const source = Array.isArray(memberDetails.members) ? memberDetails.members : [];
    const byId = new Map();
    source.forEach((member) => {
      const user = member?.user || member;
      const id = Number(user?.id || 0);
      if (id > 0 && !byId.has(id)) byId.set(id, String(user.full_name || user.username || `№${id}`));
    });
    return [...byId.entries()].sort((left, right) => left[1].localeCompare(right[1], 'ru'));
  }, [memberDetails.members]);

  return (
    <Stack spacing={1.5} data-testid="chat-search-filters">
      <TextField
        select
        size="small"
        fullWidth
        label="Автор"
        value={filters.senderUserId ? String(filters.senderUserId) : ''}
        onChange={(event) => onChange?.({ senderUserId: event.target.value })}
        inputProps={{ 'data-testid': 'chat-search-sender' }}
      >
        <MenuItem value="">Любой</MenuItem>
        {people.map(([id, name]) => (
          <MenuItem key={id} value={String(id)}>{name}</MenuItem>
        ))}
      </TextField>
    </Stack>
  );
}

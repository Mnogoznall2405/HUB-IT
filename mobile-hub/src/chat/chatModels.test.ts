import { normalizeChatConversation } from './chatModels';

function directConversation(presence: Record<string, unknown>) {
  return {
    id: 'direct-7',
    kind: 'direct',
    direct_peer: {
      id: 7,
      username: 'peer',
      presence,
    },
  };
}

describe('normalizeChatConversation presence', () => {
  it('trusts an explicit offline boolean over a stale legacy online status', () => {
    const normalized = normalizeChatConversation(directConversation({
      is_online: false,
      status: 'online',
      last_seen_at: '2026-08-02T17:40:00.000Z',
    }));

    expect(normalized?.direct_peer?.presence).toEqual({
      status: 'offline',
      is_online: false,
      last_seen_at: '2026-08-02T17:40:00.000Z',
    });
  });

  it('uses the legacy status only when the boolean is absent', () => {
    const normalized = normalizeChatConversation(directConversation({ status: 'online' }));

    expect(normalized?.direct_peer?.presence).toEqual({
      status: 'online',
      is_online: true,
      last_seen_at: null,
    });
  });
});

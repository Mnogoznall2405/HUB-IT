import { normalizeNotificationChannels } from './accountFormat';

describe('normalizeNotificationChannels', () => {
  it('enables my_files for legacy payloads and preserves an explicit opt-out', () => {
    expect(normalizeNotificationChannels().my_files).toBe(true);
    expect(normalizeNotificationChannels({ announcements: true }).my_files).toBe(true);
    expect(normalizeNotificationChannels({ my_files: false }).my_files).toBe(false);
  });
});

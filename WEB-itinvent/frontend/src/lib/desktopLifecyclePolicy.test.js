import { describe, expect, it } from 'vitest';
import { isLifecycleEventFresh, isPendingLifecycleEnvelopeFresh } from './desktopLifecyclePolicy';

describe('desktop lifecycle bridge v1', () => {
  const event = { occurredUtc: '2026-08-19T10:00:00Z' };
  const wireTime = Date.parse(event.occurredUtc);

  it.each([
    [-5001, false],
    [-5000, true],
    [-4999, true],
    [119999, true],
    [120000, true],
    [120001, false],
  ])('uses the serialized UTC second at age %i ms', (ageMs, accepted) => {
    const now = wireTime + ageMs;
    expect(isLifecycleEventFresh(event, now)).toBe(accepted);
    expect(isPendingLifecycleEnvelopeFresh({ event, receivedAt: now }, now)).toBe(accepted);
  });

  it('does not reset event age when a delayed message is received again', () => {
    const receivedAt = wireTime + 750 + 119250;
    expect(isPendingLifecycleEnvelopeFresh({ event, receivedAt }, receivedAt)).toBe(true);
    expect(isPendingLifecycleEnvelopeFresh({ event, receivedAt }, receivedAt + 1)).toBe(false);
    expect(isPendingLifecycleEnvelopeFresh({ event, receivedAt: receivedAt + 1 }, receivedAt + 1)).toBe(false);
  });

  it('does not silently accept a fractional timestamp unsupported by v1 clients', () => {
    const fractional = { occurredUtc: '2026-08-19T10:00:00.750Z' };
    expect(isLifecycleEventFresh(fractional, wireTime + 750)).toBe(false);
  });
});

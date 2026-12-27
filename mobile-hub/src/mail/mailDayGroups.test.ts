import { mailDayBucket, markMailDayGroups } from './mailDayGroups';

describe('mailDayGroups', () => {
  const now = new Date(2026, 4, 15, 14, 30); // 15 мая 2026, локальное время

  it('buckets by local calendar day', () => {
    expect(mailDayBucket(new Date(2026, 4, 15, 8, 0).toISOString(), now)).toBe('today');
    expect(mailDayBucket(new Date(2026, 4, 14, 23, 59).toISOString(), now)).not.toBe('today');
    expect(mailDayBucket(new Date(2026, 4, 14, 10, 0).toISOString(), now)).toBe('yesterday');
    expect(mailDayBucket(new Date(2026, 4, 1, 10, 0).toISOString(), now)).toBe('earlier');
    expect(mailDayBucket('', now)).toBe('earlier');
    expect(mailDayBucket(null, now)).toBe('earlier');
    expect(mailDayBucket('не дата', now)).toBe('earlier');
  });

  it('labels group starts and flags card corners', () => {
    const marks = markMailDayGroups([
      new Date(2026, 4, 15, 9, 0).toISOString(),
      new Date(2026, 4, 15, 8, 0).toISOString(),
      new Date(2026, 4, 14, 18, 0).toISOString(),
      new Date(2026, 4, 10, 8, 0).toISOString(),
      new Date(2026, 4, 9, 8, 0).toISOString(),
    ], now);
    expect(marks).toEqual([
      { label: 'Сегодня', first: true, last: false },
      { label: null, first: false, last: true },
      { label: 'Вчера', first: true, last: true },
      { label: 'Ранее', first: true, last: false },
      { label: null, first: false, last: true },
    ]);
  });

  it('keeps contiguous buckets from repeated labels', () => {
    const marks = markMailDayGroups([
      new Date(2026, 4, 13, 9, 0).toISOString(),
      new Date(2026, 4, 2, 9, 0).toISOString(),
    ], now);
    expect(marks[0]).toEqual({ label: 'Ранее', first: true, last: false });
    expect(marks[1]).toEqual({ label: null, first: false, last: true });
  });

  it('handles empty and single-item lists', () => {
    expect(markMailDayGroups([], now)).toEqual([]);
    expect(markMailDayGroups([undefined], now)).toEqual([{ label: 'Ранее', first: true, last: true }]);
  });
});

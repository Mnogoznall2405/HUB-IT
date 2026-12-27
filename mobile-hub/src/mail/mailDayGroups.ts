export type MailDayBucket = 'today' | 'yesterday' | 'earlier';

export type MailDayGroupMark = {
  /** Group label to show above this item, or null when the bucket continues. */
  label: 'Сегодня' | 'Вчера' | 'Ранее' | null;
  /** First item of a contiguous day group (rounded top corners). */
  first: boolean;
  /** Last item of a contiguous day group (rounded bottom corners). */
  last: boolean;
};

function dayKey(date: Date): number {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

export function mailDayBucket(raw: string | null | undefined, now: Date = new Date()): MailDayBucket {
  const time = raw ? new Date(raw).getTime() : NaN;
  if (!Number.isFinite(time)) return 'earlier';
  const date = new Date(time);
  const key = dayKey(date);
  if (key === dayKey(now)) return 'today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (key === dayKey(yesterday)) return 'yesterday';
  return 'earlier';
}

const bucketLabels: Record<MailDayBucket, 'Сегодня' | 'Вчера' | 'Ранее'> = {
  today: 'Сегодня',
  yesterday: 'Вчера',
  earlier: 'Ранее',
};

/**
 * Marks day-group boundaries for a mail list without reordering items:
 * compares each item's day bucket with its neighbours. Items with missing
 * or invalid dates fall into the trailing 'earlier' bucket.
 */
export function markMailDayGroups(dates: Array<string | null | undefined>, now: Date = new Date()): MailDayGroupMark[] {
  const buckets = dates.map((raw) => mailDayBucket(raw, now));
  return buckets.map((bucket, index) => {
    const previous = index > 0 ? buckets[index - 1] : null;
    const next = index < buckets.length - 1 ? buckets[index + 1] : null;
    const first = bucket !== previous;
    const last = bucket !== next;
    return { label: first ? bucketLabels[bucket] : null, first, last };
  });
}

// Address-book search index (N4): the normalized haystack per entry is built
// once per snapshot, in chunks that yield to the event loop so typing is never
// blocked. Queries are then plain `includes` checks over prepared strings.
// `byCode` maps employee_code → item index so list modes pick saved codes
// without scanning the directory.

import { normalizeText, type AddressBookEntry } from './addressBookFormat';

export const SEARCH_INDEX_CHUNK_SIZE = 100;
const INDEX_SLICE_MS = 4;
const MAX_SLICE_ROWS = 1000;

// Same normalization as the previous per-query filter — the oracle in
// `addressBookSearchIndex.test.ts` keeps the original implementation verbatim
// and asserts identical results.
export function normalizeAddressBookSearch(value: unknown): string {
  return String(value || '')
    // Russian uses the default Unicode case mapping. Avoid resolving a
    // locale for every employee when opening a cold snapshot.
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .trim();
}

function buildEntryHaystack(item: AddressBookEntry): string {
  const contacts = [
    ...(item.work_phones || []),
    ...(item.personal_phones || []),
    ...(item.work_emails || []),
    ...(item.personal_emails || []),
  ];
  const parts: unknown[] = [
    item.full_name,
    item.position,
    item.department,
    item.department_location,
    item.office_address,
    item.office_room,
    item.workplace_number,
  ];
  for (const contact of contacts) {
    parts.push(contact?.kind, contact?.value, contact?.normalized);
  }
  return normalizeAddressBookSearch(parts.join(' '));
}

export type AddressBookSearchIndex = {
  items: AddressBookEntry[];
  haystacks: string[];
  byCode: Map<string, number>;
};

// The in-memory directory reuses its immutable array until a new snapshot replaces it.
// Share even an in-progress build without retaining the directory after logout.
const builds = new WeakMap<AddressBookEntry[], Promise<AddressBookSearchIndex>>();
const lastMatches = new WeakMap<AddressBookSearchIndex, { query: string; rows: number[] }>();

export function getAddressBookSearchIndex(items: AddressBookEntry[]): Promise<AddressBookSearchIndex> {
  const existing = builds.get(items);
  if (existing) return existing;
  const build = buildAddressBookSearchIndex(items).catch(error => {
    builds.delete(items);
    throw error;
  });
  builds.set(items, build);
  return build;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function buildAddressBookSearchIndex(
  items: AddressBookEntry[],
  chunkSize?: number,
): Promise<AddressBookSearchIndex> {
  const haystacks = new Array<string>(items.length);
  const byCode = new Map<string, number>();
  // Fixed timers for every 300 entries slow down fast devices and can still
  // leave a slow device busy for an entire frame. Check the budget in batches.
  const batch = chunkSize == null ? SEARCH_INDEX_CHUNK_SIZE : Math.max(1, chunkSize);
  let started = performance.now();
  let first = 0;
  for (let index = 0; index < items.length; index += 1) {
    haystacks[index] = buildEntryHaystack(items[index]);
    const code = normalizeText(items[index]?.employee_code);
    if (code) byCode.set(code, index);
    if ((index + 1) % batch === 0 && index + 1 < items.length
      && (chunkSize != null || index + 1 - first >= MAX_SLICE_ROWS || performance.now() - started >= INDEX_SLICE_MS)) {
      await yieldToEventLoop();
      first = index + 1;
      started = performance.now();
    }
  }
  return { items, haystacks, byCode };
}

export function addressBookEntryIndicesByCode(
  index: AddressBookSearchIndex,
  codes: readonly string[],
): number[] {
  const indices: number[] = [];
  for (const code of codes) {
    const found = index.byCode.get(code);
    if (found !== undefined) indices.push(found);
  }
  return indices;
}

export function searchAddressBookIndex(
  index: AddressBookSearchIndex,
  query: string,
  indices?: readonly number[],
): AddressBookEntry[] {
  const normalized = normalizeAddressBookSearch(query);
  if (!normalized) {
    if (!indices) lastMatches.delete(index);
    return indices ? indices.map((row) => index.items[row]) : index.items;
  }
  // Appending to a normalized AND query can only remove matches. Never narrow
  // favorites or recents from a different mode's results.
  const previous = indices ? undefined : lastMatches.get(index);
  const candidates = previous && normalized.startsWith(previous.query) ? previous.rows : indices;
  const tokens = normalized.split(' ');
  const count = candidates ? candidates.length : index.haystacks.length;
  const rows: number[] = [];
  const out: AddressBookEntry[] = [];
  for (let row = 0; row < count; row += 1) {
    const itemIndex = candidates ? candidates[row] : row;
    const haystack = index.haystacks[itemIndex];
    let matched = true;
    for (const token of tokens) {
      if (!haystack.includes(token)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      out.push(index.items[itemIndex]);
      if (!indices) rows.push(itemIndex);
    }
  }
  if (!indices) lastMatches.set(index, { query: normalized, rows });
  return out;
}

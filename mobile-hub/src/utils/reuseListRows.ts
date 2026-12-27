import equal from 'fast-deep-equal';

// API responses contain fresh JSON objects. Keep references for memoized rows,
// including rows moved by a sort, without trusting timestamps or dropping fields.
export function reuseListRows<T>(current: T[], next: T[], key: (row: T) => string): T[] {
  if (!current.length || !next.length) return current.length === next.length ? current : next;
  let byKey: Map<string, T> | undefined;
  let unchanged = current.length === next.length;
  const rows = next.map((row, index) => {
    let previous: T | undefined = current[index];
    if (!previous || key(previous) !== key(row)) {
      byKey ??= new Map(current.map(item => [key(item), item]));
      previous = byKey.get(key(row));
    }
    const result = previous && equal(previous, row) ? previous : row;
    if (result !== current[index]) unchanged = false;
    return result;
  });
  return unchanged ? current : rows;
}

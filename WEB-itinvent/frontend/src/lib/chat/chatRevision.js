// Python ISO timestamps carry microseconds. Date.parse alone ties distinct
// updates in the same millisecond; keep its timezone handling and the remainder.
export function chatRevision(value) {
  if (!value) return NaN;
  const fraction = /\.(\d{4,})/.exec(value)?.[1];
  return Date.parse(value) * 1000 + (fraction ? Number(fraction.slice(3, 6).padEnd(3, '0')) : 0);
}

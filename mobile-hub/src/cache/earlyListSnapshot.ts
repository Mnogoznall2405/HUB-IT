// Display the cache only when it beats the network or the request fails.
// A late read cannot overwrite fresh rows. Keep the original request promise
// for the caller to handle errors and apply its usual ownership checks.
export function earlyListSnapshot<T>(read: Promise<T | null>, request: Promise<unknown> | null): Promise<T | null> {
  const snapshot = read.catch(() => null);
  if (!request) return snapshot;
  return Promise.race([snapshot, request.then(() => null, () => snapshot)]);
}

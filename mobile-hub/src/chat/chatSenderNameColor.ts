/** Stable Telegram-style sender colour selection.
 *
 * `senderId` is normally the numeric user id. Callers pass the display name
 * when a legacy payload has no id; a missing key returns null so they can use
 * the theme accent as the neutral fallback.
 */
export function chatSenderNameColor(
  senderId: number | string | null | undefined,
  palette: readonly string[],
): string | null {
  if (!palette.length || senderId === null || senderId === undefined) return null;
  const key = typeof senderId === 'number'
    ? (Number.isFinite(senderId) ? String(Math.trunc(senderId)) : '')
    : String(senderId);
  if (!key) return null;

  // djb2, unsigned: small, deterministic across JS engines, and consecutive
  // numeric ids land in different palette slots instead of clustering.
  let hash = 5381;
  for (let index = 0; index < key.length; index += 1) {
    hash = ((hash << 5) + hash + key.charCodeAt(index)) >>> 0;
  }
  return palette[hash % palette.length] ?? null;
}

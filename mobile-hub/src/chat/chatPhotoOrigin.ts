import type { ChatAttachment } from '../api/types';

type Frame = { x: number; y: number; width: number; height: number };
type PhotoOrigin = Frame & { at: number; source: () => Frame | null };
// No URLs, message content or global ID lookup. The next viewer must receive
// the same attachment object that was just tapped.
const origins = new WeakMap<ChatAttachment, PhotoOrigin>();

export function readChatFrame(target: unknown): Frame | null {
  try {
    const node = target as { getBoundingClientRect?: () => Frame } | null;
    const rect = node?.getBoundingClientRect?.();
    if (!rect) return null;
    const { x, y, width, height } = rect;
    return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
      ? { x, y, width, height } : null;
  } catch {
    // A recycled native view can detach between the tap and measurement.
    return null;
  }
}

export function rememberPhotoOrigin(attachment: ChatAttachment, target: unknown) {
  const source = () => {
    const rect = readChatFrame(target);
    return rect && rect.width > 8 && rect.height > 8 ? rect : null;
  };
  const rect = source();
  if (!rect) { origins.delete(attachment); return; }
  const { x, y, width, height } = rect;
  origins.set(attachment, { x, y, width, height, at: Date.now(), source });
}

export function photoOrigin(attachment?: ChatAttachment | null) {
  const frame = attachment && origins.get(attachment);
  return frame && Date.now() - frame.at < 800 ? frame : null;
}

export function clearPhotoOrigin(attachment: ChatAttachment) {
  origins.delete(attachment);
}

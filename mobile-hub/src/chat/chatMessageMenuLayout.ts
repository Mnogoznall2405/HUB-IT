export type ChatMenuAnchor = {
  x: number;
  y: number;
  width: number;
  height: number;
  tapY?: number;
  tapX?: number;
  tappedAt?: number;
  pointOnly?: boolean;
  clip?: { top: number; bottom: number };
  endTap?: () => void;
  measure?: () => Pick<ChatMenuAnchor, 'x' | 'y' | 'width' | 'height'> | null;
};

export type ChatMenuPlacement = 'above' | 'below' | 'center';

export function isUsableChatMenuAnchor(anchor?: ChatMenuAnchor | null): anchor is ChatMenuAnchor {
  return Boolean(
    anchor
    && Number.isFinite(anchor.x)
    && Number.isFinite(anchor.y)
    && Number.isFinite(anchor.width) && anchor.width > 8
    && Number.isFinite(anchor.height) && anchor.height > 8,
  );
}

// An inverted list can move between touch and measurement. Never cut a
// window in the dimmer over a different row. Keep the menu at the finger.
export function resolveMenuAnchor(anchor?: ChatMenuAnchor | null): ChatMenuAnchor | null {
  if (!anchor) return null;
  const { tapX, tapY, tappedAt } = anchor;
  const hasTap = tapX != null && tapY != null && Number.isFinite(tapX) && Number.isFinite(tapY);
  const y = Math.max(anchor.y, anchor.clip?.top ?? anchor.y);
  const bottom = Math.min(anchor.y + anchor.height, anchor.clip?.bottom ?? Infinity);
  const visible = { ...anchor, y, height: bottom - y };
  if (isUsableChatMenuAnchor(visible) && (!hasTap || (
    tapX >= visible.x && tapX <= visible.x + visible.width && tapY >= y && tapY <= bottom
  ))) return visible;
  return hasTap
    ? { x: tapX - 8, y: tapY - 8, width: 16, height: 16, tapX, tapY, tappedAt, pointOnly: true, endTap: anchor.endTap }
    : null;
}

export function placeMessageActionMenu(options: {
  anchor?: ChatMenuAnchor | null;
  viewport: { width: number; height: number };
  menu: { width: number; height: number };
  align?: 'start' | 'end';
  padding?: number;
  gap?: number;
}): { top: number; left: number; placement: ChatMenuPlacement } {
  const padding = Math.max(0, Number(options.padding ?? 12));
  const gap = Math.max(0, Number(options.gap ?? 8));
  const menuWidth = Math.max(1, options.menu.width);
  const menuHeight = Math.max(1, options.menu.height);
  const maxLeft = Math.max(padding, options.viewport.width - menuWidth - padding);
  const maxTop = Math.max(padding, options.viewport.height - menuHeight - padding);
  if (!isUsableChatMenuAnchor(options.anchor)) {
    return {
      top: Math.min(maxTop, Math.max(padding, (options.viewport.height - menuHeight) / 2)),
      left: Math.min(maxLeft, Math.max(padding, (options.viewport.width - menuWidth) / 2)),
      placement: 'center',
    };
  }
  const { anchor } = options;
  const spaceAbove = anchor.y - padding;
  const spaceBelow = options.viewport.height - (anchor.y + anchor.height) - padding;
  const placement: ChatMenuPlacement = spaceAbove >= menuHeight + gap || spaceAbove >= spaceBelow
    ? 'above'
    : 'below';
  const rawTop = placement === 'above'
    ? anchor.y - menuHeight - gap
    : anchor.y + anchor.height + gap;
  const rawLeft = options.align === 'end'
    ? anchor.x + anchor.width - menuWidth
    : anchor.x;
  return {
    top: Math.min(maxTop, Math.max(padding, rawTop)),
    left: Math.min(maxLeft, Math.max(padding, rawLeft)),
    placement,
  };
}

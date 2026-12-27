import { createContext, type RefObject } from 'react';

// Keep the loaded order in the mail stack. Route parameters carry only neighbours
// so large folders and long server IDs do not inflate each navigation request.
export type MailReadingOrder = {
  userId: number;
  mailboxId: string;
  folder: string;
  ids: string[];
};

export const MailReadingOrderContext = createContext<RefObject<MailReadingOrder | null> | null>(null);

export function messageWindow(ids: string[], current: string): string[] {
  const index = ids.indexOf(current);
  return index < 0 ? [current] : ids.slice(Math.max(0, index - 2), index + 3);
}

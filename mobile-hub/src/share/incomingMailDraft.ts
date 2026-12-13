import type { MailUploadFile } from '../api/mailApi';
import { listMailboxes, type MailMailbox } from '../api/mailMailboxesApi';
import { readNativeCollectionSnapshots } from '../cache/nativeSnapshotCache';
import { createMailComposeDraftSession } from '../mail/nativeMailComposeDrafts';
import type { NativeMailInboxSnapshot } from '../mail/useMailList';

/**
 * Where a shared piece of content can be mailed from. Offline the answer comes
 * from the cached inbox snapshots only (never the network); online the mailbox
 * list is fetched once when the user actually picks mail.
 */
export async function resolveIncomingShareMailboxes(userId: number, offlineMode: boolean): Promise<MailMailbox[]> {
  if (offlineMode) {
    const snapshots = await readNativeCollectionSnapshots<NativeMailInboxSnapshot>('mail-inbox', userId);
    const entry = snapshots
      .slice()
      .sort((left, right) => right.savedAt - left.savedAt)
      .find((item) => Array.isArray(item.data?.mailboxes));
    return entry?.data.mailboxes ?? [];
  }
  return listMailboxes(false);
}

export function pickIncomingShareMailbox(boxes: MailMailbox[]): string {
  const active = boxes.filter((box) => box.is_active !== false && String(box.id || '').trim());
  return String((active.find((box) => box.is_primary) ?? active[0])?.id || '');
}

/** Stages the share as a durable local compose draft keyed by the share id,
 * so reopening the composer never depends on a volatile in-memory handoff. */
export async function stageIncomingShareMailDraft(args: {
  userId: number;
  mailboxId: string;
  shareId: string;
  subject: string;
  body: string;
  files: MailUploadFile[];
}): Promise<void> {
  const session = createMailComposeDraftSession({
    userId: args.userId,
    mailboxId: args.mailboxId,
    mode: 'new',
    sourceId: `share:${args.shareId}`,
  });
  await session.write({
    draftId: '',
    to: '',
    cc: '',
    bcc: '',
    subject: args.subject.slice(0, 500),
    body: args.body,
    quoteHtml: '',
    replyToMessageId: '',
    forwardMessageId: '',
    retainedAttachments: [],
    files: args.files,
  });
}

import { useFocusEffect } from 'expo-router';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import type { MailAttachment, MailMessageDetail } from '../api/mailApi';
import { formatApiError } from '../api/formatError';
import { openNativeFile, shareNativeFile } from '../files/nativeAttachmentDownloads';
import { saveNativeMailAttachmentsToDirectory } from './nativeMailAttachmentSave';
import { resolveNativeMailAttachmentMimeType } from './nativeMailAttachmentVisual';
import { nativeMailAttachmentReference } from './nativeMailAttachments';
import {
  downloadMailAttachment,
  downloadMailAttachmentPreviewPdf,
  downloadMailMessageSource,
} from './nativeMailFiles';
import { mailSubject } from './nativeMailModel';

type MailAttachmentAction = 'open' | 'share' | 'preview';

type UseMailAttachmentActionsProps = {
  allowed: boolean;
  offlineMode: boolean;
  mailboxId: string;
  contextKey: string;
  setError: (value: string) => void;
};

export function useMailAttachmentActions({
  allowed,
  offlineMode,
  mailboxId,
  contextKey,
  setError,
}: UseMailAttachmentActionsProps) {
  const [busyAttachment, setBusyAttachment] = useState('');
  const inFlight = useRef<AbortController | null>(null);
  const focused = useRef(false);
  const scope = useMemo(() => ({ allowed, offlineMode, contextKey, mailboxId }), [allowed, offlineMode, contextKey, mailboxId]);
  const current = useRef(scope);
  const cancel = useCallback(() => {
    const old = inFlight.current;
    inFlight.current = null;
    old?.abort();
  }, []);

  useLayoutEffect(() => {
    current.current = scope;
    setBusyAttachment('');
    return cancel;
  }, [scope, cancel]);

  useFocusEffect(useCallback(() => {
    focused.current = true;
    if (!inFlight.current) setBusyAttachment('');
    return () => {
      focused.current = false;
      cancel();
    };
  }, [cancel]));

  const run = useCallback(async (
    key: string,
    fallback: string,
    work: (signal: AbortSignal) => Promise<void>,
  ) => {
    if (!scope.allowed || current.current !== scope || !focused.current || inFlight.current) return;
    const owner = new AbortController();
    inFlight.current = owner;
    setBusyAttachment(key);
    setError('');
    try {
      await work(owner.signal);
    } catch (cause) {
      if (!owner.signal.aborted) setError(formatApiError(cause, fallback));
    } finally {
      if (inFlight.current === owner) {
        inFlight.current = null;
        setBusyAttachment('');
      }
    }
  }, [scope, setError]);

  const runAttachment = useCallback(async (
    message: MailMessageDetail,
    attachment: MailAttachment,
    action: MailAttachmentAction,
  ) => {
    if (!message || attachment.downloadable === false || (scope.offlineMode && action === 'preview')) return;
    await run(nativeMailAttachmentReference(attachment), action === 'share'
      ? 'Не удалось поделиться вложением.'
      : action === 'preview'
        ? 'Не удалось открыть PDF-предпросмотр.'
        : 'Не удалось открыть вложение.', async (signal) => {
      const scopedMailboxId = String(message.mailbox_id || scope.mailboxId);
      if (action === 'preview') {
        const preview = await downloadMailAttachmentPreviewPdf(message.id, scopedMailboxId, attachment, { signal });
        if (signal.aborted) return;
        await openNativeFile(preview, 'application/pdf');
        return;
      }
      const file = await downloadMailAttachment(message.id, scopedMailboxId, attachment, {
        signal,
        cacheOnly: scope.offlineMode,
      });
      if (signal.aborted) return;
      const mimeType = resolveNativeMailAttachmentMimeType(attachment, file.type);
      if (action === 'share') await shareNativeFile(file, attachment.name, mimeType, signal);
      else await openNativeFile(file, mimeType);
    });
  }, [run, scope]);

  const saveAllAttachments = useCallback(async (
    message: MailMessageDetail,
    attachments: MailAttachment[],
  ) => {
    if (!message || scope.offlineMode) return;
    await run('__all__', 'Не удалось сохранить вложения.', async (signal) => {
      const result = await saveNativeMailAttachmentsToDirectory(
        message.id,
        String(message.mailbox_id || scope.mailboxId),
        attachments,
        signal,
      );
      if (signal.aborted || result.cancelled) return;
      if (result.failed.length) {
        setError(`Сохранено ${result.saved.length} из ${attachments.length}. Не удалось: ${result.failed.map((item) => item.name).join(', ')}.`);
      } else {
        Alert.alert('Вложения сохранены', `Сохранено вложений: ${result.saved.length}. Папка: «${result.directoryName}».`);
      }
    });
  }, [run, scope, setError]);

  const shareSource = useCallback(async (message: MailMessageDetail) => {
    if (!message || scope.offlineMode) return;
    await run('__source__', 'Не удалось скачать исходник письма.', async (signal) => {
      const file = await downloadMailMessageSource(
        message.id,
        String(message.mailbox_id || scope.mailboxId),
        mailSubject(message),
        { signal },
      );
      if (signal.aborted) return;
      await shareNativeFile(file, `${mailSubject(message)}.eml`, 'message/rfc822', signal);
    });
  }, [run, scope]);

  return { busyAttachment, runAttachment, saveAllAttachments, shareSource };
}

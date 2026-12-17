import { useLayoutEffect, useRef, useState } from 'react';
import Typography from '@mui/material/Typography';
import { AssistantButton } from './AssistantControls';

import { myFilesOfficeAPI } from '../../api/myFilesOffice';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';

/**
 * Local private download of the exact pinned saved-document bytes as PDF. The pin
 * travels in the request header; the server re-verifies it before and after the
 * conversion, so a changed document never reaches the download. Nothing fires on
 * mount, on a synthetic click or after the account/session the click belonged to
 * is gone; unmounting aborts the in-flight request.
 */
export default function SavedDocumentPdf({ fileId, fileName, sha256, userId, onVerified, onStale }) {
  const pending = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    const changed = () => {
      if (pending.current && !pending.current.session.isCurrent()) pending.current.controller.abort();
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, changed);
    return () => {
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, changed);
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [fileId, sha256, userId]);

  const download = async (event) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected || pending.current) return;
    const session = captureBrowserAccountSession();
    if (!session.isCurrent() || session.userKey !== String(userId)) {
      setError('Сессия изменилась. Откройте документ заново.');
      return;
    }
    const controller = new AbortController();
    pending.current = { controller, session };
    setBusy(true);
    setError('');
    try {
      const { data } = await myFilesOfficeAPI.exportSavedPdf(fileId, sha256, controller.signal);
      if (controller.signal.aborted || !session.isCurrent()) return;
      if (!(data instanceof Blob) || data.size < 10 || data.type.split(';')[0] !== 'application/pdf') throw new Error('Invalid PDF');
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      try {
        link.href = url;
        link.download = fileName.replace(/\.[^.]+$/, '.pdf');
        document.body.appendChild(link);
        link.click();
        onVerified();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (e) {
      if (!controller.signal.aborted && session.isCurrent()) {
        if (e.response?.status === 409) {
          onStale();
          return;
        }
        setError(({
          404: 'Документ недоступен или ещё проверяется. Проверьте «Мои файлы».',
          503: 'Экспорт PDF сейчас недоступен.',
        })[e.response?.status] || 'Не удалось получить PDF. Повторите позже.');
      }
    } finally {
      if (pending.current?.controller === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <>
      <AssistantButton type="button" size="small" onClick={download} disabled={busy} aria-busy={busy}
        aria-label={`Скачать PDF: ${fileName}`}>
        Скачать PDF
      </AssistantButton>
      <Typography component="span" variant="caption" role="status"
        color={error ? 'error.main' : 'text.secondary'} hidden={!busy && !error}>
        {busy ? 'Готовим PDF…' : error}
      </Typography>
    </>
  );
}

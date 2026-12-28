import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Box, Button } from '@mui/material';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { sha256Hex } from '../../api/assistantDocumentTransfer';
import chatAiActionsAPI from '../../api/chatAiActions';

const DocumentPreviewDialog = lazy(() => import('../documentPreview/DocumentPreviewDialog'));

async function preview(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  if (ext === 'xlsx') {
    const { parseExcelWorkbookFromBlob } = await import('../../lib/excelPreview');
    return { kind: 'office_excel', sourceKind: 'excel', excelWorkbook: await parseExcelWorkbookFromBlob(file) };
  }
  if (ext === 'docx') {
    const { wordText } = await import('../../lib/assistantWordPreview');
    return { kind: 'text', sourceKind: 'word', subtitle: 'Текст документа без оформления', textPreview: await wordText(file) };
  }
  if (['txt', 'csv', 'tsv'].includes(ext)) {
    const text = new TextDecoder().decode(await file.slice(0, 262144).arrayBuffer());
    return { kind: 'text', textPreview: { text, truncated: file.size > 262144 } };
  }
  if (['pdf', 'jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
    const type = ext === 'pdf' ? 'application/pdf' : 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
    return { kind: ext === 'pdf' ? 'pdf' : 'image', objectUrl: URL.createObjectURL(file.slice(0, file.size, type)) };
  }
  return { kind: 'unsupported', sourceKind: ext === 'pptx' ? 'presentation' : '' };
}

// The source is either a portal-owned receipt reader or an action-relative index.
// Never follow a URL or file identifier supplied by a message.
export default function AttachmentOpen({ name, size, digest, actionId, index, read, disabled }) {
  const [view, setView] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(null);

  const close = () => {
    active.current?.abort();
    active.current = null;
    setView(null);
    setBusy(false);
    setError('');
  };
  useEffect(() => {
    window.addEventListener(BROWSER_ACCOUNT_EVENT, close);
    return () => {
      active.current?.abort();
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, close);
    };
  }, []);
  useEffect(() => () => {
    if (view?.objectUrl) URL.revokeObjectURL(view.objectUrl);
  }, [view]);

  const open = async (event) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected || active.current || disabled) return;
    const session = captureBrowserAccountSession();
    if (!session.isCurrent()) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const file = read ? await read(signal, session) : new File([
        await chatAiActionsAPI.readMailAttachment(actionId, index, signal),
      ], name, { type: 'application/octet-stream' });
      if (signal.aborted || !session.isCurrent()) return;
      if (!file || file.name !== name || file.size !== size || await sha256Hex(await file.arrayBuffer()) !== digest.toLowerCase()) {
        setError('Файл не совпадает с вложением. Обновите карточку.');
        return;
      }
      const result = await preview(file).catch(() => ({ kind: 'unsupported' }));
      if (signal.aborted || !session.isCurrent()) {
        if (result.objectUrl) URL.revokeObjectURL(result.objectUrl);
        return;
      }
      setView({ ...result, file, session });
    } catch {
      if (!signal.aborted && session.isCurrent()) setError('Не удалось открыть вложение. Проверьте доступ и повторите.');
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        active.current = null;
      }
    }
  };

  const download = () => {
    if (!view?.session.isCurrent()) return;
    const url = URL.createObjectURL(view.file);
    const link = document.createElement('a');
    link.download = name;
    link.href = url;
    try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 10000); }
  };

  return (
    <>
      <Button size="small" aria-label={'Открыть ' + name} disabled={disabled || busy} onClick={open}
        sx={{ textTransform: 'none', minWidth: 0, flexShrink: 0, px: 1 }}>
        {busy ? 'Читаю…' : 'Открыть'}
      </Button>
      {error && <Box role="alert" sx={{ fontSize: 13, color: 'error.main', flexBasis: '100%' }}>{error}</Box>}
      {view && (
        <Suspense fallback={<span role="status">Открываю…</span>}>
          <DocumentPreviewDialog open title={name} kind={view.kind} sourceKind={view.sourceKind}
            subtitle={view.subtitle} objectUrl={view.objectUrl} textPreview={view.textPreview}
            excelWorkbook={view.excelWorkbook} onClose={close} onDownloadOriginal={download}
            desktopOpenFileName={name} originalLabel="Скачать оригинал" />
        </Suspense>
      )}
    </>
  );
}

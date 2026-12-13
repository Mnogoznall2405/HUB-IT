import { useLayoutEffect, useRef, useState } from 'react';
import {
  Alert, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Radio, RadioGroup,
  Stack, TextField, Typography,
} from '@mui/material';
import chatAiActionsAPI from '../../api/chatAiActions';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { AssistantButton as Button } from './AssistantControls';

const keyOf = (item) => JSON.stringify([item.article_id, item.attachment_id]);
const sameFile = (a, b) => keyOf(a) === keyOf(b) && a.title === b.title && a.file_name === b.file_name
  && a.updated_at === b.updated_at;

export default function DesktopTemplateSource({ request, userId, bindingId, controller }) {
  const [account] = useState(captureBrowserAccountSession);
  const [search, setSearch] = useState({ query: request.query ?? '', delay: 0 });
  const searchInput = useRef(null);
  const [items, setItems] = useState(null);
  const [selection, setSelection] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const transfer = useRef(null);
  const cancel = () => controller.decideTemplate(request, null);
  const current = () => account.userKey === String(userId) && account.isCurrent();

  const lookupTemplates = (query, delay = 0) => {
    setSelection(null);
    setPreview(null);
    setItems(null);
    setError('');
    setSearch({ query, delay });
  };

  useLayoutEffect(() => {
    const invalidate = () => { if (!current()) cancel(); };
    invalidate();
    window.addEventListener(BROWSER_ACCOUNT_EVENT, invalidate);
    window.addEventListener('storage', invalidate);
    return () => {
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, invalidate);
      window.removeEventListener('storage', invalidate);
      transfer.current?.abort();
    };
  }, [account, userId, controller, request]);

  useLayoutEffect(() => {
    if (!current()) return undefined;
    const lookup = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await chatAiActionsAPI.searchDesktopTemplates(bindingId, search.query.trim(), lookup.signal);
        if (!lookup.signal.aborted && current()) setItems(result);
      } catch {
        if (!lookup.signal.aborted) setError('Не удалось открыть бланки. Проверьте доступ к базе знаний.');
      }
    }, search.delay);
    return () => { clearTimeout(timer); lookup.abort(); };
  }, [bindingId, search, account, userId]);

  useLayoutEffect(() => {
    if (!selection || !current()) return undefined;
    const lookup = new AbortController();
    const load = async () => {
      try {
        const result = await chatAiActionsAPI.readDesktopTemplate(bindingId, selection, lookup.signal);
        if (!sameFile(selection, result) || !/^[a-f0-9]{64}$/.test(result.revision)
            || !/^[a-f0-9]{64}$/.test(result.sha256)) throw new Error();
        if (!lookup.signal.aborted && current()) setPreview(result);
      } catch {
        if (!lookup.signal.aborted) {
          setSelection(null);
          setError('Не удалось проверить файл. Обновите список или выберите другой бланк.');
        }
      }
    };
    load();
    return () => lookup.abort();
  }, [selection, account, bindingId, userId]);

  const submit = async (event) => {
    if (!event.nativeEvent.isTrusted || !preview || transfer.current || !current()) return;
    const task = new AbortController();
    transfer.current = task;
    setBusy(true);
    setError('');
    try {
      const data = await chatAiActionsAPI.readDesktopTemplate(bindingId, preview, task.signal);
      if (data.byteLength !== preview.size_bytes || data.byteLength > 8 * 1024 * 1024) throw new Error();
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      if (Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') !== preview.sha256) throw new Error();
      if (!task.signal.aborted && current() && !controller.decideTemplate(
        request, { name: preview.file_name, bytes: new Uint8Array(data) }, () => !task.signal.aborted && current(),
      )) throw new Error();
    } catch {
      if (task.signal.aborted || !current()) return;
      transfer.current = null;
      setBusy(false);
      setSelection(null);
      setPreview(null);
      setError('Файл изменился или недоступен. Выберите бланк заново.');
    }
  };

  return (
    <Dialog open onClose={cancel} aria-labelledby="desktop-template-title" fullWidth maxWidth="xs"
      TransitionProps={{ onEntered: (container) => {
        // A remounted MUI focus trap can leave focus on the container instead of the search input.
        if (container === container.ownerDocument.activeElement) searchInput.current?.focus();
      } }}
      PaperProps={{ sx: { m: { xs: 1, sm: 4 }, width: '100%', borderRadius: '14px' } }}>
      <DialogTitle id="desktop-template-title" sx={{ px: { xs: 1.5, sm: 3 } }}>Корпоративный бланк</DialogTitle>
      <DialogContent dividers sx={{ px: { xs: 1.5, sm: 3 }, overscrollBehavior: 'contain' }}>
        <Stack spacing={1.5}>
          <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{request.text}</Typography>
          <Typography variant="body2" color="text.secondary">
            В эту беседу OpenCode попадёт копия файла из базы знаний. Оригинал не изменится.
          </Typography>
          <TextField autoFocus inputRef={searchInput} size="small" label="Поиск бланка" value={search.query}
            disabled={busy} inputProps={{ maxLength: 200 }} onChange={(event) => {
              const query = event.target.value;
              lookupTemplates(query, query ? 250 : 0);
            }} />
          {error && (
            <Alert severity="error" sx={{ '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } }}>
              {error}
              <Button sx={{ display: 'block', mt: 0.5, px: 0.5 }} onClick={() => {
                lookupTemplates(search.query);
                searchInput.current?.focus();
              }}>Повторить поиск</Button>
            </Alert>
          )}
          <RadioGroup aria-label="Бланки из базы знаний" value={selection ? keyOf(selection) : ''}
            onChange={(_, key) => {
              if (busy) return;
              setPreview(null);
              setError('');
              setSelection(items.find((item) => keyOf(item) === key));
            }}>
            {items?.map((item) => (
              <FormControlLabel key={keyOf(item)} value={keyOf(item)} control={<Radio />} disabled={busy}
                sx={{ m: 0, py: 0.5, minHeight: 44, overflowWrap: 'anywhere', borderRadius: 1,
                  bgcolor: selection === item ? 'action.selected' : undefined,
                  '&:focus-within': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 } }}
                label={<Stack component="span">
                  <Typography component="span" variant="body2">{item.title}</Typography>
                  <Typography component="span" variant="caption" color="text.secondary">{item.file_name}</Typography>
                </Stack>} />
            ))}
          </RadioGroup>
          <Typography variant="caption" role="status" sx={{ overflowWrap: 'anywhere' }}>
            {error ? '' : busy ? 'Передаём копию…' : !items ? 'Ищем бланки…'
              : !items.length ? 'Бланков Word, Excel или PowerPoint до 8 МБ не найдено.'
                : preview ? `${preview.file_name} · ${Math.ceil(preview.size_bytes / 1024)} КБ · SHA-256 ${preview.sha256.slice(0, 12)}`
                  : selection ? 'Проверяем версию…' : 'Выберите файл для проверки.'}
          </Typography>
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 0.5, p: 1.5 }} disableSpacing>
        <Button onClick={cancel}>Отмена</Button>
        <Button variant="contained" onClick={submit} disabled={busy || !preview} sx={{ transition: 'none' }}>Передать копию</Button>
      </DialogActions>
    </Dialog>
  );
}

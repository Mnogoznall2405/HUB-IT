import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, IconButton, InputAdornment, LinearProgress, Stack, TextField, Typography } from '@mui/material';
import AttachFileRounded from '@mui/icons-material/AttachFileRounded';
import CloseRounded from '@mui/icons-material/CloseRounded';
import InsertDriveFileOutlined from '@mui/icons-material/InsertDriveFileOutlined';
import { CHAT_MAX_FILE_BYTES, CHAT_MAX_FILE_COUNT, formatFileSize, isArchiveFile } from '../../../chat/chatHelpers';
import { buildChatUploadSignature } from '../../../chat/chatUploadPrep';
import SendRounded from '@mui/icons-material/SendRounded';
import { useTheme } from '@mui/material/styles';
import { buildChatUiTokens, CHAT_FONT_FAMILY } from '../../../chat/chatUiTokens';
import { buildChatThreadWallpaperSx } from '../../../../pages/chat/chatThreadWallpaper';
import hubTaskDiscussionAPI from '../../../../api/hubTaskDiscussion';
import { TaskDiscussionInlineContext } from '../../../chat/TaskDiscussionToolbarContext';

const EMPTY_DISCUSSION = { conversation_id: null };
const Discussion = lazy(() => import('../TaskDiscussionWorkspace'));

function Attachment({ file, sending, remove }) {
  const [preview, setPreview] = useState('');
  useEffect(() => {
    if (!/^image\/(png|jpeg|webp|gif|bmp)$/i.test(file.type)) return undefined;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <Stack direction="row" spacing={1} alignItems="center"
    sx={{ p: 0.75, border: '1px solid', borderColor: 'divider', borderRadius: '8px', minWidth: 0 }}>
    {preview
      ? <Box component="img" src={preview} alt={'Предпросмотр ' + file.name}
        sx={{ width: 52, height: 40, objectFit: 'contain', borderRadius: '5px' }} />
      : <InsertDriveFileOutlined sx={{ color: 'text.secondary' }} />}
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Typography variant="body2" noWrap title={file.name}>{file.name}</Typography>
      <Typography variant="caption" color="text.secondary">{formatFileSize(file.size)}</Typography>
    </Box>
    <IconButton aria-label={'Убрать ' + file.name} size="small" disabled={sending} onClick={remove}>
      <CloseRounded fontSize="small" />
    </IconButton>
  </Stack>;
}

export default function TaskSideDiscussion({ taskId, canWrite, firstMessage, onExpand, request, setRequest, draft, setDraft }) {
  const [binding, setBinding] = useState(null);
  const { send, sending, failed, sentLink, files, changeFiles } = firstMessage;
  const picker = useRef(null);
  const [warning, setWarning] = useState('');
  const composingFirst = canWrite && (sending || failed || files.length > 0);
  const link = sentLink || (composingFirst ? EMPTY_DISCUSSION : binding);
  const [problem, setProblem] = useState(false);
  const [retry, setRetry] = useState(0);
  const theme = useTheme();
  const ui = useMemo(() => buildChatUiTokens(theme), [theme]);
  const inline = useMemo(() => ({ canWrite, onExpand }), [canWrite, onExpand]);
  const input = useRef(null);
  const draftAccent = useRef(null);
  function highlightReply() {
    if (!window.matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
    draftAccent.current?.animate?.([{ opacity: 0 }, { opacity: 1, offset: 0.22 }, { opacity: 0 }],
      { duration: 720, easing: 'ease-out' });
  }


  useEffect(() => {
    if (sentLink || composingFirst) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    setProblem(false);
    setBinding(null);
    hubTaskDiscussionAPI.getTaskDiscussion(taskId, { signal }).then(data => {
      if (signal.aborted) return;
      if (String(data?.task_id) !== String(taskId) || data.kind !== 'task') throw new Error();
      setBinding(data);
    }).catch(() => { if (!signal.aborted) setProblem(true); });
    return () => controller.abort();
  }, [taskId, retry, composingFirst, sentLink]);

  useEffect(() => {
    if (request && input.current && !link?.conversation_id) {
      if (request.fromAssistant) {
        const combined = draft ? draft + '\n\n' + request.text : request.text;
        if (combined.length > 4000) {
          setWarning('В первом сообщении не более 4000 символов. Сократите черновик или попросите ассистента ответить короче.');
        } else {
          setWarning('');
          setDraft(combined);
          highlightReply();
        }
      } else setDraft(previous => previous || request.text);
      setRequest(null);
      input.current.focus();
    }
  }, [request, link, draft, setDraft, setRequest]);

  function attach(incoming) {
    if (sending || !incoming.length) return;
    if (incoming.some(isArchiveFile)) return setWarning('Архивы нельзя отправлять в чат.');
    if (incoming.some(file => !file.size)) return setWarning('Пустой файл отправить нельзя.');
    const seen = new Set(files.map(buildChatUploadSignature));
    const additions = incoming.filter(file => {
      const signature = buildChatUploadSignature(file);
      if (seen.has(signature)) return false;
      seen.add(signature);
      return true;
    });
    if (!additions.length) return setWarning('Эти файлы уже добавлены.');
    const next = [...files, ...additions];
    if (next.length > CHAT_MAX_FILE_COUNT) return setWarning('За раз можно отправить до ' + CHAT_MAX_FILE_COUNT + ' файлов.');
    if (next.reduce((sum, file) => sum + file.size, 0) > CHAT_MAX_FILE_BYTES) {
      return setWarning('Общий размер файлов не должен превышать ' + formatFileSize(CHAT_MAX_FILE_BYTES) + '.');
    }
    setWarning('');
    changeFiles(next);
    input.current?.focus();
  }

  function paste(event) {
    const data = event.clipboardData;
    const incoming = data?.files?.length ? Array.from(data.files)
      : Array.from(data?.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
    if (!incoming.length) return;
    event.preventDefault();
    attach(incoming);
  }

  function handleKeyDown(event) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) void send();
  }

  return <Stack component="section" aria-label="Чат задачи" sx={{
    position: 'relative', minWidth: 0, overflow: 'hidden',
    height: 'clamp(280px, min(49dvh, 100dvh - 322px), 480px)',
    '@container task-desk (max-width: 1070px)': { height: 'clamp(280px, min(49dvh, 100dvh - 378px), 480px)' },
  }}>
    <Box ref={draftAccent} aria-hidden="true" sx={{
      position: 'absolute', pointerEvents: 'none', zIndex: 1, opacity: 0, bottom: 0, left: 0, right: 0, height: 48,
      color: 'primary.main', borderBottom: '2px solid', borderRadius: '0 0 10px 10px',
      background: 'linear-gradient(transparent, color-mix(in srgb, currentColor 12%, transparent))',
    }} />
    {problem ? <Alert severity="warning" action={<Button onClick={() => setRetry(n => n + 1)}>Повторить</Button>}>
      Не удалось открыть обсуждение.
    </Alert> : !link ? <LinearProgress aria-label="Загрузка обсуждения" /> : link.conversation_id ? <>
      <Suspense fallback={<LinearProgress />}>
        <TaskDiscussionInlineContext.Provider value={inline}>
          <Discussion inline pendingText={canWrite ? draft : ''} taskId={taskId} conversationId={link.conversation_id} draftRequest={request}
            onDraftHandled={occupied => {
              if (request?.fromAssistant && !occupied) highlightReply();
              setRequest(null);
              if (!occupied) setDraft('');
            }} />
        </TaskDiscussionInlineContext.Provider>
      </Suspense>
    </> : <Stack spacing={1} sx={{ px: 2, py: 1.5, flex: 1, minHeight: 0, ...buildChatThreadWallpaperSx(theme, ui) }}>
      <Stack alignItems="center" justifyContent="center" sx={{ flex: 1 }}>
        {!failed && !warning && !files.length && <Typography variant="body2" sx={{
          borderRadius: '16px', px: 1.5, py: 0.5, fontFamily: CHAT_FONT_FAMILY,
          bgcolor: ui.servicePillBg, color: ui.servicePillText,
        }}>Обсуждение ещё не начато</Typography>}
      </Stack>
      {canWrite && <>
        <Stack spacing={1} sx={{ minHeight: 0, overflowY: 'auto', scrollbarWidth: 'thin',
          '& > *': { flexShrink: 0 }, '&:empty': { display: 'none' } }}>
          {failed && <Alert severity="warning">Не удалось подтвердить отправку. Черновик сохранён. Попробуйте ещё раз.</Alert>}
          {warning && <Alert severity="warning" onClose={() => setWarning('')}>{warning}</Alert>}
          {files.length > 0 && <Stack spacing={0.75} sx={{ bgcolor: ui.composerInputBg, borderRadius: '12px', p: 0.75 }}>
            {files.map(file => <Attachment key={buildChatUploadSignature(file)} file={file} sending={sending}
              remove={() => { setWarning(''); changeFiles(files.filter(item => item !== file)); }} />)}
          </Stack>}
        </Stack>
        <input ref={picker} type="file" multiple hidden disabled={sending} onChange={event => {
          const incoming = Array.from(event.target.files || []);
          event.target.value = '';
          attach(incoming);
        }} />
        <TextField placeholder="Напишите сообщение…" inputRef={input} multiline minRows={1} maxRows={5}
          sx={{ flexShrink: 0, '& .MuiOutlinedInput-root': {
            bgcolor: ui.composerInputBg, borderRadius: '23px', px: 2, py: 0.75, minHeight: 44,
            fontFamily: CHAT_FONT_FAMILY, fontSize: 15, boxShadow: ui.shadowSoft,
            '& fieldset': { borderColor: 'transparent' },
            '&.Mui-focused fieldset': { borderWidth: 1, borderColor: ui.composerActionBg },
          } }}
          value={draft} onChange={event => setDraft(event.target.value)} onPaste={paste}
          inputProps={{ 'aria-label': 'Написать в обсуждение', maxLength: 4000, readOnly: sending, onKeyDown: handleKeyDown }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <IconButton aria-label="Прикрепить к сообщению" title="Прикрепить файл" edge="start"
                  disabled={sending} onClick={() => picker.current?.click()}>
                  <AttachFileRounded fontSize="small" />
                </IconButton>
              </InputAdornment>
            ),
            endAdornment: (
              <InputAdornment position="end">
                <IconButton aria-label="Отправить сообщение" title="Отправить сообщение (Enter)" color="primary"
                  disabled={sending || (!draft.trim() && !files.length)} onClick={() => void send()}>
                  {sending ? <CircularProgress size={20} /> : <SendRounded fontSize="small" />}
                </IconButton>
              </InputAdornment>
            ),
          }} />
      </>}
    </Stack>}
  </Stack>;
}

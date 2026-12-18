import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Box, Button, IconButton, Stack, Typography } from '@mui/material';
import DownloadIcon from '@mui/icons-material/Download';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ForumOutlinedIcon from '@mui/icons-material/ForumOutlined';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import chatAttachmentsAPI from '../../../../api/chatAttachments';
import hubTaskDiscussionAPI from '../../../../api/hubTaskDiscussion';
import { CHAT_SOCKET_CONVERSATION_REMOVED_EVENT, CHAT_SOCKET_MESSAGE_DELETED_EVENT } from '../../../../lib/chatSocket';
import { buildAttachmentBlobPayload, downloadBlobFile } from '../../../mail/mailMessageFileActions';

const kinds = [
  ['file', 'files', 'Документы'],
  ['image', 'photos', 'Фото'],
  ['video', 'videos', 'Видео'],
  ['audio', 'audio', 'Аудио'],
];
const actionSx = { minWidth: '44px !important', minHeight: '44px !important', flexShrink: 0 };

function groupsFrom(summary) {
  return kinds.map(([kind, field, label]) => {
    const items = summary[`recent_${field}`] || [];
    const count = Number(summary[`${field}_count`]) || items.length;
    return { kind, label, items, count, more: count > items.length, cursor: items.at(-1)?.id };
  }).filter((group) => group.count > 0);
}

export default function TaskDiscussionFiles({ taskId, onOpenMessage, formatFileSize, formatDateTime }) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [groups, setGroups] = useState([]);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState(null);
  const [busy, setBusy] = useState('');
  const conversation = useRef('');
  const request = useRef(null);

  const clear = useCallback(() => {
    request.current?.abort();
    request.current = null;
    conversation.current = '';
    setGroups([]);
    setProblem(null);
    setNotice('');
    setBusy('');
  }, []);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (!expanded) return undefined;
    const invalidate = (event) => {
      const id = event.detail?.conversation_id || event.detail?.payload?.conversation_id;
      if (!conversation.current || !id || id !== conversation.current) return;
      clear();
      setProblem({
        text: event.type === CHAT_SOCKET_CONVERSATION_REMOVED_EVENT
          ? 'Нет доступа к файлам обсуждения.'
          : 'Список файлов изменился.',
      });
    };
    window.addEventListener(CHAT_SOCKET_CONVERSATION_REMOVED_EVENT, invalidate);
    window.addEventListener(CHAT_SOCKET_MESSAGE_DELETED_EVENT, invalidate);
    return () => {
      window.removeEventListener(CHAT_SOCKET_CONVERSATION_REMOVED_EVENT, invalidate);
      window.removeEventListener(CHAT_SOCKET_MESSAGE_DELETED_EVENT, invalidate);
    };
  }, [clear, expanded]);

  const run = async (group = null, file = null) => {
    if (request.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setBusy(file ? `file:${file.id}` : group?.kind || 'summary');
    setProblem(null);
    setNotice('');
    try {
      if (file) {
        const response = await chatAttachmentsAPI.downloadAttachment(file.message_id, file.id, { signal });
        if (signal.aborted) return;
        const { blob, filename } = buildAttachmentBlobPayload({
          response,
          attachment: { name: file.file_name, content_type: file.mime_type },
        });
        downloadBlobFile(blob, filename, { preferOpenFallback: true });
      } else if (group) {
        const page = await chatAttachmentsAPI.getConversationAttachments(
          conversation.current,
          { kind: group.kind, limit: 20, before_attachment_id: group.cursor },
          { signal },
        );
        if (signal.aborted) return;
        const cursor = page.next_before_attachment_id;
        if (page.has_more && (!cursor || cursor === group.cursor)) throw new Error('Invalid cursor');
        const merged = new Map([...group.items, ...page.items].map((item) => [item.id, item]));
        setGroups((prev) => prev.map((row) => (row.kind === group.kind ? {
          ...row,
          items: [...merged.values()],
          cursor,
          more: Boolean(page.has_more),
        } : row)));
      } else {
        const link = await hubTaskDiscussionAPI.getTaskDiscussion(taskId, { signal });
        if (signal.aborted) return;
        if (String(link?.task_id) !== String(taskId) || link.kind !== 'task') throw new Error('Unexpected discussion');
        if (!link.conversation_id) {
          setNotice('Обсуждение ещё не создано.');
          return;
        }
        conversation.current = link.conversation_id;
        const data = await chatAttachmentsAPI.getConversationAssetsSummary(conversation.current, { signal });
        if (signal.aborted) return;
        const next = groupsFrom(data);
        setGroups(next);
        if (!next.length) setNotice('В обсуждении пока нет файлов.');
      }
    } catch (error) {
      if (signal.aborted) return;
      const status = error?.response?.status;
      if ([401, 403, 404].includes(status)) {
        clear();
        setProblem({
          text: status === 404 ? 'Файл или обсуждение недоступны.' : 'Нет доступа к файлам обсуждения.',
        });
      } else {
        setProblem({
          text: file ? 'Не удалось скачать файл.' : 'Не удалось загрузить файлы.',
          group,
          file,
        });
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy('');
      }
    }
  };

  const renderProblem = (group = null) => {
    if (!problem) return null;
    if (group && problem.group?.kind !== group.kind) return null;
    if (!group && problem.group) return null;
    return (
      <Box role="alert" sx={{ mt: 0.5 }}>
        <Typography variant="body2">{problem.text}</Typography>
        <Button sx={{ minHeight: '44px !important' }} onClick={() => void run(problem.group, problem.file)}>
          Повторить
        </Button>
      </Box>
    );
  };

  return (
    <Box
      sx={{
        minWidth: 0,
        mt: 1,
        pt: 1,
        borderTop: 1,
        borderColor: 'divider',
        '& .MuiButtonBase-root.Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: -2 },
      }}
    >
      <Button
        fullWidth
        aria-expanded={expanded}
        aria-controls={panelId}
        startIcon={<ForumOutlinedIcon />}
        endIcon={<ExpandMoreIcon sx={{ transform: expanded ? 'rotate(180deg)' : undefined }} />}
        sx={{
          minHeight: '44px !important',
          justifyContent: 'flex-start',
          fontWeight: 800,
          textTransform: 'none',
          '& .MuiButton-endIcon': { ml: 'auto' },
        }}
        onClick={() => {
          if (expanded) clear();
          else void run();
          setExpanded(!expanded);
        }}
      >
        Из обсуждения
      </Button>
      <Box id={panelId} role="region" aria-label="Из обсуждения" hidden={!expanded}>
        <Typography role="status" variant="body2" color="text.secondary">
          {busy === 'summary' ? 'Загрузка файлов…' : busy.startsWith('file:') ? 'Скачивание…' : busy ? 'Загрузка…' : notice}
        </Typography>
        {groups.map((group) => (
          <Box key={group.kind} sx={{ mt: 1.5 }}>
            <Typography component="h4" variant="subtitle2" sx={{ fontWeight: 800 }}>
              {`${group.label} (${group.count})`}
            </Typography>
            {group.items.map((file) => (
              <Stack key={file.id} direction="row" alignItems="center" sx={{ py: 0.75, gap: 0.25, minWidth: 0 }}>
                <Box sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>{file.file_name}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    {`${formatFileSize(file.file_size)} · ${formatDateTime(file.created_at)}`}
                  </Typography>
                </Box>
                <IconButton
                  sx={actionSx}
                  title="К сообщению"
                  aria-label={`К сообщению: ${file.file_name}`}
                  onClick={() => onOpenMessage(file.message_id)}
                >
                  <ChatBubbleOutlineIcon fontSize="small" />
                </IconButton>
                <IconButton
                  sx={actionSx}
                  title="Скачать"
                  aria-label={`Скачать ${file.file_name} из обсуждения`}
                  disabled={Boolean(busy)}
                  onClick={() => void run(null, file)}
                >
                  <DownloadIcon fontSize="small" />
                </IconButton>
              </Stack>
            ))}
            {group.more && problem?.group?.kind !== group.kind && (
              <Button
                disabled={Boolean(busy)}
                sx={{ minHeight: '44px !important', textTransform: 'none' }}
                onClick={() => void run(group)}
              >
                {`Показать ещё · ${group.label}`}
              </Button>
            )}
            {renderProblem(group)}
          </Box>
        ))}
        {renderProblem()}
      </Box>
    </Box>
  );
}

import { Box, Stack, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ReplyRounded from '@mui/icons-material/ReplyRounded';
import ForwardRounded from '@mui/icons-material/ForwardRounded';
import MailOutlineRounded from '@mui/icons-material/MailOutlineRounded';
import ChatBubbleOutlineRounded from '@mui/icons-material/ChatBubbleOutlineRounded';
import TaskAltRounded from '@mui/icons-material/TaskAltRounded';
import FactCheckOutlined from '@mui/icons-material/FactCheckOutlined';
import ScheduleRounded from '@mui/icons-material/ScheduleRounded';
import CheckCircleOutlineRounded from '@mui/icons-material/CheckCircleOutlineRounded';
import ErrorOutlineRounded from '@mui/icons-material/ErrorOutlineRounded';
import AttachFileRounded from '@mui/icons-material/AttachFileRounded';
import WarningAmberRounded from '@mui/icons-material/WarningAmberRounded';
import InfoOutlined from '@mui/icons-material/InfoOutlined';
import LockOutlined from '@mui/icons-material/LockOutlined';
import BlockOutlined from '@mui/icons-material/BlockOutlined';
import AttachmentOpen from './AttachmentOpen';
import { formatFileSize } from '../../lib/myFilesPreview';

const symbols = {
  'office.mail.reply': ReplyRounded,
  'office.mail.forward': ForwardRounded,
  'office.mail.send': MailOutlineRounded,
  'chat.message.send': ChatBubbleOutlineRounded,
};

const small = { fontSize: 'max(13px, 0.8125rem)', lineHeight: 1.32, color: 'text.secondary' };
const normal = { fontSize: 'max(14px, 0.875rem)', lineHeight: 1.35, overflowWrap: 'anywhere' };
const scrollText = {
  ...normal, whiteSpace: 'pre-wrap', maxHeight: 'min(16dvh, 108px)', overflowY: 'auto', userSelect: 'text',
  scrollbarGutter: 'stable', px: 0.25, mx: -0.25,
};
export const reviewStyle = {
  containerType: 'inline-size',
  containerName: 'hub-review',
  minWidth: 0,
  overflowWrap: 'anywhere',
  px: 0.5, py: 0.25,
  color: 'text.primary',
  '& :is([tabindex="0"], summary):focus-visible': {
    outline: '2px solid currentColor', outlineOffset: 2, borderRadius: '4px',
  },
  '& [tabindex="0"], & summary': { scrollMarginBlock: '12px 76px' },
  '@media (prefers-reduced-motion: reduce)': {
    '& button, & .MuiTouchRipple-root *': { transitionDuration: '0s', animationDuration: '0s' },
  },
};

export const reviewButtons = (theme, sticky = true) => ({
  display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap',
  borderTop: '1px solid', borderColor: 'divider', pt: 0.75,
  '&& .MuiButton-root': {
    fontWeight: 600, fontSize: 'max(14px, 0.875rem)', letterSpacing: 0,
    minHeight: 34, px: 1.25, py: 0.5, lineHeight: 1.4, borderRadius: '9px', boxShadow: 'none',
    '&.Mui-disabled': {
      bgcolor: 'action.disabledBackground', borderColor: 'transparent', color: 'text.secondary', opacity: 0.72,
    },
    '&[data-check-address="true"]:not(.Mui-disabled)': {
      color: 'text.primary', bgcolor: alpha(theme.palette.warning.main, 0.1),
      border: '1px solid', borderColor: 'warning.main',
      '&:hover': { bgcolor: alpha(theme.palette.warning.main, 0.19) },
    },
    '&.MuiButton-text': { marginInlineStart: 'auto', color: 'text.secondary' },
    '&.MuiButton-outlined:not(.Mui-disabled)': { color: 'text.primary', borderColor: 'divider' },
  },
  '@container hub-review (min-width: 430px)': {
    position: sticky ? 'sticky' : 'static', bottom: 0, zIndex: 1, pb: 0.25,
    bgcolor: theme.palette.mode === 'dark' ? '#1d1d1d' : '#fff',
  },
  '@container hub-review (max-width: 429px)': {
    '&&& .MuiButton-root.MuiButtonBase-root': { flex: '1 1 36%', minHeight: 44, px: 1 },
    '&&& .MuiButton-root.MuiButtonBase-root.MuiButton-contained': { flexBasis: '100%' },
  },
});

export function ReviewHeading({ actionType, title, summary, label, status, uncertain }) {
  const Mark = symbols[actionType] || (actionType.startsWith('office.task.') ? TaskAltRounded : FactCheckOutlined);
  const completed = !uncertain && status === 'confirmed';
  const warning = uncertain || status === 'failed' || status === 'expired';
  const State = completed ? CheckCircleOutlineRounded : warning ? ErrorOutlineRounded : status === 'cancelled' ? BlockOutlined : ScheduleRounded;
  const tone = completed ? 'success.main' : warning ? 'warning.main' : 'text.secondary';
  return (
    <Stack spacing={0.75}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 0.75, flexWrap: 'wrap' }}>
        <Stack direction="row" spacing={0.75} alignItems="center" sx={{ minWidth: 0 }}>
          <Box sx={(theme) => ({
            display: 'grid', placeItems: 'center', width: 28, height: 28, flexShrink: 0, borderRadius: '10px',
            color: theme.palette.mode === 'dark' ? 'primary.light' : 'primary.dark',
            bgcolor: alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.22 : 0.09),
          })}>
            <Mark sx={{ fontSize: 18 }} />
          </Box>
          <Typography component="h3" sx={{ fontWeight: 650, fontSize: 'max(15px, 0.9375rem)', lineHeight: 1.25, letterSpacing: '-0.01em' }}>
            {title}
          </Typography>
        </Stack>
        <Box component="span" role="status" sx={(theme) => ({
          ...small, color: tone, display: 'inline-flex', alignItems: 'center', gap: 0.65, fontWeight: 500,
          borderRadius: '8px', py: 0.375, px: 0.75, maxWidth: '100%',
          bgcolor: completed ? alpha(theme.palette.success.main, 0.1)
            : warning ? alpha(theme.palette.warning.main, 0.1) : 'action.hover',
        })}>
          <State sx={{ fontSize: 16, flexShrink: 0 }} />
          {label}
        </Box>
      </Box>
      {summary && <Typography sx={{ ...normal, fontSize: 'max(15px, 0.9375rem)', fontWeight: 600 }}>{summary}</Typography>}
    </Stack>
  );
}

export function ReviewTask({ fields, text, label }) {
  return (
    <Stack spacing={0.75}>
      {text && (
        <Box role="region" aria-label={label} tabIndex={0} sx={scrollText}>{String(text)}</Box>
      )}
      <Box component="dl" sx={{
        m: 0, display: 'grid', gap: '6px 12px', gridTemplateColumns: 'repeat(auto-fit, minmax(min(165px, 100%), 1fr))',
        borderRadius: '10px', bgcolor: 'action.hover', px: 1.25, py: 0.75,
        '@container hub-review (max-width: 445px)': {
          gridTemplateColumns: '1fr', gap: '5px', px: 1, py: 0.75,
          '& > div': { display: 'grid', gridTemplateColumns: 'minmax(0, 35%) minmax(0, 1fr)', gap: 1 },
        },
      }}>
        {fields.filter(([, value]) => value).map(([field, value]) => (
          <Box key={field} sx={{ minWidth: 0 }}>
            <Box component="dt" sx={small}>{field}</Box>
            <Box component="dd" sx={{ ...normal, m: 0, fontWeight: field === 'Срок' ? 650 : 550, fontVariantNumeric: 'tabular-nums' }}>
              {field === 'Приоритет' ? (
                <Box component="span" sx={{ display: 'inline-flex', alignItems: 'baseline', gap: 0.75 }}>
                  <Box component="span" aria-hidden="true" sx={{
                    width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
                    bgcolor: value === 'Высокий' ? 'warning.main' : 'text.secondary',
                  }} />
                  {String(value)}
                </Box>
              ) : String(value)}
            </Box>
          </Box>
        ))}
      </Box>
    </Stack>
  );
}

export function ReviewFile({ file, saved = false, actionId, index }) {
  const bytes = Number(saved ? file.size : file.size_bytes);
  return (
    <Stack direction="row" alignItems="flex-start" spacing={1} aria-label={saved ? 'Закреплённый документ' : undefined}
      sx={{ bgcolor: 'action.hover', borderRadius: '9px', px: 1, py: 0.25, alignItems: 'center' }}>
      <AttachFileRounded sx={{ fontSize: 19, mt: 0.25, color: 'text.secondary' }} />
      <Box sx={{
        minWidth: 0, flex: 1,
        '@container hub-review (max-width: 389px)': {
          display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.25,
          '& > div': { flex: 1, minWidth: 0 },
          '& > details[open]': { width: '100%' },
          '& summary': { display: 'grid', placeItems: 'center', minWidth: 38, minHeight: 40 },
          '& summary > span': { display: 'none' },
          '& summary > svg': { display: 'block' },
        },
        '@container hub-review (min-width: 390px)': {
          display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '2px 12px',
          '& > details': { marginInlineStart: 'auto' }, '& > details[open]': { width: '100%' },
        },
      }}>
        <Box sx={{ display: 'flex', alignItems: 'baseline', gap: '2px 10px', flexWrap: 'wrap' }}>
          <Box component="bdi" sx={{ ...normal, fontWeight: 600 }}>{file.file_name}</Box>
          {Number.isFinite(bytes) && <Box sx={small}>{formatFileSize(bytes)}</Box>}
          {saved && actionId && file.sha256 && (
            <AttachmentOpen name={file.file_name} size={bytes} digest={file.sha256} actionId={actionId} index={index} />
          )}
        </Box>
        {file.sha256 && (
          <Box component="details" sx={{ ...small, '&[open] summary': { mb: 0.75 } }}>
            <Box component="summary" sx={{
              width: 'fit-content', minHeight: { xs: 32, sm: 26 }, lineHeight: { xs: '32px', sm: '26px' }, cursor: 'pointer',
              textDecoration: 'underline', textUnderlineOffset: '3px', textDecorationColor: 'divider',
            }} aria-label="Сведения о файле">
              <span>Сведения о файле</span>
              <InfoOutlined sx={{ fontSize: 19, display: 'none' }} />
            </Box>
            {Number.isFinite(bytes) && <Box>{bytes} байт</Box>}
            <Box component="code" sx={{ display: 'block', overflowWrap: 'anywhere' }}>SHA-256 {file.sha256}</Box>
          </Box>
        )}
      </Box>
    </Stack>
  );
}

function mailboxAddress(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length <= 254 && /^[^\s<>,;@"']+@[^\s<>,;@"']+\.[^\s<>,;@"']+$/u.test(text)
    ? text.toLowerCase() : '';
}

export function DeliveryNotice({ mail, isForward, anchor, pending }) {
  const source = isForward ? mail.forward_source : mail.reply_source;
  const checkAddress = pending && (anchor === 'unanchored' || anchor === 'no_input');
  const to = Array.isArray(mail.to) ? mail.to : [];
  const recipient = to.length === 1 ? mailboxAddress(to[0]) : '';
  const sender = !isForward && mailboxAddress(source?.sender);
  const differentReply = pending && sender && recipient && sender !== recipient;
  const multipleReply = pending && !isForward && source && to.length > 1;
  return (
    <>
      {(differentReply || multipleReply) && (
        <Stack direction="row" spacing={1} alignItems="flex-start" sx={(theme) => ({
          ...normal, borderRadius: '9px', p: 0.75, bgcolor: alpha(theme.palette.primary.main, 0.09),
        })}>
          <InfoOutlined sx={{ fontSize: 19, color: 'primary.main' }} />
          <Box sx={{ minWidth: 0 }}>
            <strong>{multipleReply ? 'У ответа несколько получателей.' : 'Адрес ответа отличается от адреса отправителя.'}</strong>
            {sender && <Box sx={{ ...small, mt: 0.25 }}>Письмо пришло от <bdi>{source.sender}</bdi></Box>}
          </Box>
        </Stack>
      )}
      {checkAddress && (
        <Stack role="alert" direction="row" alignItems="flex-start" spacing={1} sx={(theme) => ({
          p: 0.75, borderRadius: '9px', bgcolor: alpha(theme.palette.warning.main, 0.1), color: 'text.primary',
          borderInlineStart: '3px solid', borderColor: 'warning.main',
        })}>
          <WarningAmberRounded sx={{ color: 'warning.main', fontSize: 19 }} />
          <Box sx={{ fontSize: 'max(14px, 0.875rem)', lineHeight: 1.45 }}>
            <strong>Проверьте адрес.</strong>{' '}
            {anchor === 'unanchored'
              ? 'Сверьте всех получателей с вашим запросом.'
              : 'Не удалось сверить получателей с вашим запросом.'}
          </Box>
        </Stack>
      )}
    </>
  );
}

export function ReviewMail({ mail, isForward, body, anchor, pending, actionId }) {
  const source = isForward ? mail.forward_source : mail.reply_source;
  const pinned = isForward || mail.delivery_pinned === true;
  const to = Array.isArray(mail.to) ? mail.to : [];
  const files = Array.isArray(source?.attachments) && isForward ? source.attachments : [];
  const saved = [mail.saved_document, ...(Array.isArray(mail.additional_documents) ? mail.additional_documents : [])]
    .map((file, index) => ({ file, index })).filter(({ file }) => file && typeof file === 'object' && file.file_name);
  const fields = [
    ['Кому', to.join(', ') || 'не указано'],
    ['Копия', Array.isArray(mail.cc) && mail.cc.join(', ')],
    ['Скрытая копия', (Array.isArray(mail.bcc) && mail.bcc.join(', ')) || Number(mail.bcc_count || 0)],
    ['С ящика', source?.mailbox_email || (isForward && (mail.mailbox_id || 'не указан'))],
    ['Тема', mail.subject || 'без темы'],
  ];
  return (
    <Stack spacing={0.625} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Box component="dl" sx={{
        m: 0, display: 'grid', gap: '2px 12px', gridTemplateColumns: 'fit-content(32%) minmax(0, 1fr)',
        '@container hub-review (max-width: 286px)': { gap: '2px', gridTemplateColumns: 'minmax(0, 1fr)', '& dd': { mb: 0.75 } },
      }}>
        {fields.filter(([, value]) => value).map(([field, value]) => (
          <Box key={field} sx={{ display: 'contents' }}>
            <Box component="dt" sx={{ ...small, pt: '2px' }}>{field}</Box>
            <Box component="dd" sx={{ ...normal, m: 0, minWidth: 0, fontWeight: field === 'Кому' || field === 'Тема' ? 600 : 400 }}>
              <bdi>{String(value)}</bdi>
              {pending && pinned && field === 'Кому' && to.length > 0 && (
                <Box component="span" sx={{
                  ...small, fontWeight: 400, display: 'inline-flex', alignItems: 'center', gap: 0.5,
                  ml: 1.25, verticalAlign: 'middle', maxWidth: '100%',
                  '@container hub-review (max-width: 430px)': { display: 'flex', mt: 0.25, ml: 0 },
                }}>
                  <LockOutlined sx={{ fontSize: 14 }} />
                  {to.length > 1 ? 'Адреса закреплены' : 'Адрес закреплён'}
                </Box>
              )}
            </Box>
          </Box>
        ))}
      </Box>
      <DeliveryNotice mail={mail} isForward={isForward} pending={pending} anchor={anchor} />
      {isForward && !body && <Box sx={small}>Без комментария</Box>}
      {body && (
        <Box sx={{ borderTop: '1px solid', borderColor: 'divider', pt: 0.75 }}>
          {isForward && <Box sx={{ ...small, mb: 0.4 }}>Комментарий</Box>}
          <Box role="region" tabIndex={0} aria-label={isForward ? 'Комментарий' : 'Текст письма'} sx={scrollText}>{body}</Box>
        </Box>
      )}
      {(source || isForward) && (
        <Box sx={{ borderInlineStart: '3px solid', borderColor: 'divider', pl: 1.5 }}>
          <Box sx={small}>Исходное письмо · <bdi>{source?.sender || 'отправитель не указан'}</bdi></Box>
          <Box sx={{ fontSize: 'max(14px, 0.875rem)', fontWeight: 600, lineHeight: 1.45 }}>{source?.subject || 'без темы'}</Box>
          {isForward && (
            <Box component="blockquote" role="region" tabIndex={0} aria-label="Цитата исходного письма"
              sx={{ ...scrollText, m: 0, mt: 0.5, maxHeight: 90, fontSize: 'max(14px, 0.875rem)' }}>
              {source?.quote || 'Нет текста'}
            </Box>
          )}
        </Box>
      )}
      {isForward && !files.length && <Box sx={small}>Без вложений</Box>}
      {(isForward || Number(mail.attachment_count) > 0) && (files.length > 1 || Number(mail.attachment_count) > saved.length + files.length) && (
        <Box sx={small}>Вложения · {isForward ? files.length : Number(mail.attachment_count)}</Box>
      )}
      {files.map((file, i) => <ReviewFile key={i} file={file} />)}
      {saved.map(({ file, index }) => (
        <ReviewFile key={[actionId, index, file.sha256, pending].join(':')} saved file={file}
          actionId={pending ? actionId : null} index={index} />
      ))}
    </Stack>
  );
}

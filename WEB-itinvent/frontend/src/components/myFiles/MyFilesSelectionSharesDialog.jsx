import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  MenuItem,
  Stack,
  TextField,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import CollectionsBookmarkOutlinedIcon from '@mui/icons-material/CollectionsBookmarkOutlined';
import ContentCopyOutlinedIcon from '@mui/icons-material/ContentCopyOutlined';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import LinkOffOutlinedIcon from '@mui/icons-material/LinkOffOutlined';
import OpenInNewOutlinedIcon from '@mui/icons-material/OpenInNewOutlined';

import { myFilesAPI } from '../../api/myFiles';
import { formatRuCount } from '../../lib/ruPlural';

const KIND_OPTIONS = [
  { value: '', label: 'Все типы' },
  { value: 'file', label: 'Файлы' },
  { value: 'folder', label: 'Папки' },
  { value: 'selection', label: 'Мои подборки' },
];

// SQLite datetimes are stored in UTC without an offset suffix — interpret them
// as UTC instead of local time.
const parseUtcDate = (value) => {
  if (!value) return null;
  let normalized = String(value);
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(normalized)) {
    normalized = `${normalized.replace(' ', 'T')}Z`;
  }
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatExpiry = (value) => {
  if (!value) return 'Без срока';
  const date = parseUtcDate(value);
  if (!date) return 'Срок неизвестен';
  return `До ${date.toLocaleString('ru-RU')}`;
};

const formatCreated = (value) => {
  const date = parseUtcDate(value);
  return date ? date.toLocaleString('ru-RU') : '';
};

const sourceLocation = (source) => [source?.library_name || 'Мой диск', ...(source?.folder_path || [])].join(' / ');

const selectionTitle = (count) => `Подборка · ${formatRuCount(count, 'файл', 'файла', 'файлов')}`;

const linkTitle = (link) => {
  if (link.kind === 'selection') return selectionTitle(Number(link.file_count || 0));
  return String(link.sources?.[0]?.name || '');
};

// Disambiguates same-looking rows: first filenames of a collection, falling
// back to the creation date when no member names are available.
const linkPreview = (link) => {
  // Direct rows are already titled with the exact filename — the location
  // path is what tells two same-named objects apart.
  if (link.kind !== 'selection') return link.sources?.[0] ? sourceLocation(link.sources[0]) : '';
  const names = (link.sources || []).map((source) => source.name).filter(Boolean);
  if (names.length > 0) {
    const head = names.slice(0, 2).join(', ');
    return names.length > 2 ? `${head}, …` : head;
  }
  const created = formatCreated(link.created_at);
  return created ? `создана ${created}` : '';
};

const linkUrl = (link) => (
  link.kind === 'file'
    ? myFilesAPI.buildPublicUrl(link.token)
    : myFilesAPI.buildPublicFolderUrl(link.token)
);

function LinkIcon({ kind }) {
  const sx = { color: 'text.secondary', flex: '0 0 auto' };
  if (kind === 'folder') return <FolderOutlinedIcon fontSize="small" sx={sx} />;
  if (kind === 'selection') return <CollectionsBookmarkOutlinedIcon fontSize="small" sx={sx} />;
  return <InsertDriveFileOutlinedIcon fontSize="small" sx={sx} />;
}

export default function MyFilesSelectionSharesDialog({ fileIds, onClose, onOpenSource, onDirectRevoked }) {
  const theme = useTheme();
  const fullScreen = useMediaQuery(theme.breakpoints.down('sm'));
  const creating = fileIds.length > 0;
  const [links, setLinks] = useState([]);
  const [loading, setLoading] = useState(!creating);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const [kind, setKind] = useState('');
  const [scope, setScope] = useState('');
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [manualUrlToken, setManualUrlToken] = useState('');
  const [expandedTokens, setExpandedTokens] = useState(() => new Set());

  useEffect(() => {
    if (creating) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setLoadFailed(false);
    myFilesAPI.listPublicLinks({ signal })
      .then((rows) => { if (!signal.aborted) setLinks(rows); })
      .catch(() => { if (!signal.aborted) setLoadFailed(true); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [creating, attempt]);

  const scopeOptions = useMemo(() => {
    const byId = new Map();
    links.forEach((link) => {
      (link.sources || []).forEach((source) => {
        if (source.library_id) byId.set(String(source.library_id), source.library_name || 'Общая папка');
      });
    });
    return [
      { value: '', label: 'Все расположения' },
      { value: 'personal', label: 'Мой диск' },
      ...[...byId.entries()].map(([value, label]) => ({ value, label })),
    ];
  }, [links]);

  useEffect(() => {
    if (scope && !scopeOptions.some((option) => option.value === scope)) setScope('');
  }, [scope, scopeOptions]);

  const query = search.trim().toLocaleLowerCase('ru');
  const visible = links.filter((link) => (!kind || kind === link.kind) && ((!scope && !query) || (link.sources || []).some((s) => (
    (!scope || (s.library_id || 'personal') === scope)
    && (!query || String(s.name || '').toLocaleLowerCase('ru').includes(query))
  ))));

  const clearFeedback = () => {
    setStatus('');
    if (!pending) setError('');
  };

  const copyLink = async (link) => {
    const url = linkUrl(link);
    setError('');
    try {
      await navigator.clipboard.writeText(url);
      setManualUrlToken('');
      setStatus('Ссылка скопирована.');
    } catch {
      // Clipboard can be unavailable (permissions, insecure context) — show the
      // URL in a selectable field instead of pretending the copy succeeded.
      setManualUrlToken(link.token);
      setStatus('Выделите и скопируйте ссылку из поля.');
    }
  };

  const create = async () => {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const link = await myFilesAPI.createSelectionShare(fileIds);
      setLinks([{ ...link, kind: 'selection', sources: [] }]);
      setCreated(true);
      setStatus('Ссылка создана.');
    } catch {
      setError('Не удалось создать ссылку. Проверьте, что все выбранные файлы доступны для публикации.');
    } finally {
      setBusy(false);
    }
  };

  const closeConfirm = () => {
    if (busy) return;
    setPending(null);
    setError('');
  };

  const confirmRevoke = async () => {
    const link = pending;
    if (!link) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (link.kind === 'selection') await myFilesAPI.revokeSelectionShare(link.token);
      else {
        const id = link.sources?.[0]?.id;
        if (!id) throw new Error('missing source');
        if (link.kind === 'folder') await myFilesAPI.revokeFolderShare(id);
        else await myFilesAPI.revokeShare(id);
        onDirectRevoked?.(link.kind, id);
      }
      setLinks((rows) => rows.filter((row) => row.token !== link.token));
      if (manualUrlToken === link.token) setManualUrlToken('');
      setPending(null);
      setStatus('Ссылка отключена.');
    } catch {
      setError('Не удалось отключить ссылку.');
    } finally {
      setBusy(false);
    }
  };

  const toggleExpanded = (token) => {
    setExpandedTokens((current) => {
      const next = new Set(current);
      if (next.has(token)) next.delete(token);
      else next.add(token);
      return next;
    });
  };

  const renderRow = (link) => {
    const sources = link.sources || [];
    const first = sources[0] || null;
    const isSelection = link.kind === 'selection';
    const total = Number(link.file_count || 0);
    const accessible = sources.length;
    const expanded = expandedTokens.has(link.token);
    // The freshly created selection carries no member inventory — member
    // expansion, availability counters and zero-copy rules apply to the
    // managed inventory only.
    const showMembers = isSelection && !creating;
    const copyDisabled = busy || (showMembers && accessible === 0);
    const preview = linkPreview(link);
    return (
      <Box key={link.token} role="group" aria-label={linkTitle(link)} sx={{ py: 1.25 }}>
        <Stack direction="row" useFlexGap spacing={1} alignItems="center" sx={{ minWidth: 0, flexWrap: 'wrap' }}>
          {showMembers ? (
            <IconButton
              size="small"
              aria-label={expanded ? 'Свернуть список файлов подборки' : 'Развернуть список файлов подборки'}
              aria-expanded={expanded}
              onClick={() => toggleExpanded(link.token)}
              sx={{ width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 }, flex: '0 0 auto' }}
            >
              {expanded ? <ExpandMoreRoundedIcon fontSize="small" /> : <ChevronRightRoundedIcon fontSize="small" />}
            </IconButton>
          ) : null}
          <LinkIcon kind={link.kind} />
          <Box sx={{ flex: { xs: '1 1 0', sm: '1 1 140px' }, minWidth: 0 }}>
            <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
              {linkTitle(link)}
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
              {isSelection
                ? `${formatExpiry(link.expires_at)}${showMembers && accessible < total ? ` · Доступно ${accessible} из ${total}` : ''}`
                : `${sourceLocation(first)} · ${formatExpiry(link.expires_at)}`}
            </Typography>
            {isSelection && preview ? (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                {preview}
              </Typography>
            ) : null}
          </Box>
          <Stack
            direction="row"
            useFlexGap
            spacing={0.5}
            alignItems="center"
            sx={{
              flex: { xs: '1 1 100%', sm: '0 1 auto' },
              maxWidth: '100%',
              minWidth: 0,
              flexWrap: 'wrap',
              justifyContent: { xs: 'flex-start', sm: 'flex-end' },
              '& .MuiButton-root': { minHeight: { xs: 44, sm: 36 } },
            }}
          >
            {!isSelection && first && onOpenSource ? (
              <Button
                size="small"
                startIcon={<OpenInNewOutlinedIcon />}
                onClick={() => onOpenSource(first, link.kind)}
              >
                {link.kind === 'folder' ? 'Открыть папку' : 'Показать в папке'}
              </Button>
            ) : null}
            <Button
              size="small"
              startIcon={<ContentCopyOutlinedIcon />}
              disabled={copyDisabled}
              onClick={() => void copyLink(link)}
            >
              Копировать
            </Button>
            <Button
              size="small"
              color="error"
              startIcon={<LinkOffOutlinedIcon />}
              disabled={busy}
              onClick={() => { setError(''); setStatus(''); setPending(link); }}
            >
              Отключить
            </Button>
          </Stack>
        </Stack>
        {(creating || manualUrlToken === link.token) ? (
          <TextField
            size="small"
            fullWidth
            label="Ссылка"
            value={linkUrl(link)}
            inputProps={{ readOnly: true }}
            onFocus={(event) => event.target.select()}
            sx={{ mt: 1 }}
          />
        ) : null}
        {showMembers && expanded ? (
          <Box sx={{ mt: 0.75, pl: { xs: 0, sm: 5 } }}>
            {sources.length > 0 ? sources.map((source) => (
              <Stack
                key={source.id}
                direction="row"
                useFlexGap
                spacing={1}
                alignItems="center"
                sx={{ py: 0.25, minWidth: 0, flexWrap: 'wrap' }}
              >
                <Typography variant="body2" color="text.secondary" sx={{ flex: '1 1 140px', minWidth: 0, overflowWrap: 'anywhere' }}>
                  {source.name} — {sourceLocation(source)}
                </Typography>
                {onOpenSource ? (
                  <Button
                    size="small"
                    variant="text"
                    sx={{ flexShrink: 0, minHeight: { xs: 44, sm: 36 } }}
                    onClick={() => onOpenSource(source, 'file')}
                  >
                    Показать в папке
                  </Button>
                ) : null}
              </Stack>
            )) : (
              <Typography variant="body2" color="text.secondary" sx={{ py: 0.25 }}>
                Файлы подборки сейчас недоступны.
              </Typography>
            )}
          </Box>
        ) : null}
      </Box>
    );
  };

  return (
    <>
      <Dialog
        open
        onClose={busy ? undefined : onClose}
        maxWidth="md"
        fullWidth
        fullScreen={fullScreen}
        aria-labelledby="my-files-selection-shares-title"
      >
        <DialogTitle id="my-files-selection-shares-title">
          {creating ? 'Публичные ссылки на файлы' : 'Публичные ссылки'}
        </DialogTitle>
        <DialogContent dividers>
          <Stack spacing={1.5}>
            {creating ? (
              <Alert severity="warning">
                Любой человек по ссылке сможет скачать выбранные файлы ({fileIds.length}) без входа. Ссылка действует 7 дней или до отключения.
              </Alert>
            ) : null}
            {error && !pending ? <Alert severity="error">{error}</Alert> : null}
            {status ? <Typography role="status" variant="body2">{status}</Typography> : null}

            {creating ? (
              links[0] ? renderRow(links[0]) : null
            ) : (
              <>
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ minWidth: 0 }}>
                  <TextField
                    size="small"
                    label="Поиск по названию"
                    value={search}
                    onChange={(event) => { setSearch(event.target.value); clearFeedback(); }}
                    sx={{ flex: 1, minWidth: 0 }}
                  />
                  <TextField
                    select
                    size="small"
                    label="Тип"
                    value={kind}
                    onChange={(event) => { setKind(event.target.value); clearFeedback(); }}
                    SelectProps={{ displayEmpty: true }}
                    InputLabelProps={{ shrink: true }}
                    sx={{ minWidth: { sm: 150 } }}
                  >
                    {KIND_OPTIONS.map((option) => (
                      <MenuItem key={option.value} value={option.value}>{option.label}</MenuItem>
                    ))}
                  </TextField>
                  <TextField
                    select
                    size="small"
                    label="Расположение"
                    value={scope}
                    onChange={(event) => { setScope(event.target.value); clearFeedback(); }}
                    SelectProps={{ displayEmpty: true }}
                    InputLabelProps={{ shrink: true }}
                    sx={{ minWidth: { xs: 0, sm: 160 }, width: { xs: '100%', sm: 200 }, maxWidth: '100%' }}
                  >
                    {scopeOptions.map((option) => (
                      <MenuItem key={option.value} value={option.value}>{option.label}</MenuItem>
                    ))}
                  </TextField>
                </Stack>

                {loading ? (
                  <Typography role="status" variant="body2">Загрузка ссылок…</Typography>
                ) : loadFailed ? (
                  <Alert
                    severity="error"
                    action={(
                      <Button color="inherit" size="small" onClick={() => retry((value) => value + 1)}>
                        Повторить
                      </Button>
                    )}
                  >
                    Не удалось загрузить список ссылок.
                  </Alert>
                ) : links.length === 0 ? (
                  <Typography role="status" variant="body2">Нет активных ссылок.</Typography>
                ) : visible.length === 0 ? (
                  <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: 'wrap' }}>
                    <Typography role="status" variant="body2">По запросу ничего не найдено.</Typography>
                    <Button
                      size="small"
                      onClick={() => { setSearch(''); setKind(''); setScope(''); clearFeedback(); }}
                    >
                      Сбросить
                    </Button>
                  </Stack>
                ) : (
                  <Box>
                    {visible.map((link, index) => (
                      <Box key={link.token}>
                        {index > 0 ? <Divider /> : null}
                        {renderRow(link)}
                      </Box>
                    ))}
                  </Box>
                )}
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={onClose}>Закрыть</Button>
          {creating && !created ? (
            <Button variant="contained" disabled={busy} onClick={() => void create()}>Создать ссылку</Button>
          ) : null}
        </DialogActions>
      </Dialog>

      <Dialog
        open={Boolean(pending)}
        onClose={closeConfirm}
        maxWidth="xs"
        fullWidth
        aria-labelledby="my-files-revoke-link-title"
      >
        <DialogTitle id="my-files-revoke-link-title">Отключить ссылку?</DialogTitle>
        <DialogContent dividers>
          <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
            {pending ? `Ссылка на «${linkTitle(pending)}» перестанет работать. Файлы останутся на диске.` : ''}
          </Typography>
          {pending && linkPreview(pending) ? (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5, overflowWrap: 'anywhere' }}>
              {linkPreview(pending)}
            </Typography>
          ) : null}
          {error && pending ? <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert> : null}
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={closeConfirm}>Отмена</Button>
          <Button color="error" variant="contained" disabled={busy} onClick={() => void confirmRevoke()}>
            Отключить ссылку
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Autocomplete,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  TextField,
  Typography,
} from '@mui/material';

import { hubTasksAPI } from '../../api/hubTasks';
import { hubTaskSupportAPI } from '../../api/hubTaskSupport';
import { getStatusMeta, getTaskAssignee } from './chatHelpers';

const personLabel = (person) => String(person?.full_name || person?.username || '');

const resolveDueAt = (value) => {
  const normalized = String(value || '').trim();
  if (!normalized) return { iso: null, invalid: false };
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return { iso: null, invalid: true };
  return { iso: parsed.toISOString(), invalid: false };
};

export default function ChatMessageTaskDialog({
  source,
  onClose,
  onSource,
  onOpenTask,
  onShare,
}) {
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [assignee, setAssignee] = useState(null);
  const [personInput, setPersonInput] = useState('');
  const [project, setProject] = useState(null);
  const [projectInput, setProjectInput] = useState('');
  const [projects, setProjects] = useState([]);
  const [people, setPeople] = useState([]);
  const [peopleLoading, setPeopleLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [peopleError, setPeopleError] = useState(false);
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [pending, setPending] = useState(null);
  const [retryBlocked, setRetryBlocked] = useState(false);
  const [task, setTask] = useState(null);
  const [error, setError] = useState('');
  const [validated, setValidated] = useState(false);
  const titleRef = useRef(null);
  const personRef = useRef(null);
  const projectRef = useRef(null);
  const dueRef = useRef(null);
  const projectEdited = useRef(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setLoadError(false);
    hubTaskSupportAPI.getTaskProjects()
      .then((payload) => {
        if (!live) return;
        const list = (payload?.items || []).filter((item) => item.is_active !== false);
        setProjects(list);
        if (!projectEdited.current) {
          const choice = list.find((item) => item.id === 'general-tasks' || item.code === 'GENERAL' || item.name === 'Общие задачи') || (list.length === 1 ? list[0] : null);
          setProject(choice);
          setProjectInput(choice?.name || '');
        }
      })
      .catch(() => {
        if (live) setLoadError(true);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => { live = false; };
  }, [round]);

  useEffect(() => {
    let live = true;
    setPeopleError(false);
    setPeople([]);
    setPeopleLoading(true);
    const timer = window.setTimeout(() => {
      hubTaskSupportAPI.getAssignees({ q: query.trim(), limit: 30 })
        .then((payload) => {
          if (live) setPeople(payload?.items || []);
        })
        .catch(() => {
          if (live) setPeopleError(true);
        })
        .finally(() => {
          if (live) setPeopleLoading(false);
        });
    }, query ? 220 : 0);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, round]);

  const assigneeOptions = useMemo(() => {
    if (!assignee || people.some((person) => person.id === assignee.id)) return people;
    return [assignee, ...people];
  }, [assignee, people]);

  const badTitle = title.trim().length < 3;
  const dueAt = resolveDueAt(due);
  const invalidDue = Boolean(due && dueAt.invalid);
  const frozen = busy || Boolean(pending);

  const save = async (event) => {
    event.preventDefault();
    if (lock.current || task) return;
    setValidated(true);
    if (!pending && (badTitle || !assignee || !project || invalidDue)) {
      (badTitle ? titleRef : !assignee ? personRef : !project ? projectRef : dueRef).current?.focus();
      return;
    }
    if (!pending && !globalThis.crypto?.randomUUID) {
      setError('Для создания задачи откройте HUB-IT по HTTPS в обновлённом браузере.');
      return;
    }
    const payload = pending || {
      request_id: globalThis.crypto.randomUUID(),
      conversation_id: source.conversationId,
      message_id: source.messageId,
      title: title.trim(),
      project_id: String(project.id),
      assignee_user_id: Number(assignee.id),
      due_at: due ? dueAt.iso : null,
    };
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await hubTasksAPI.createTaskFromMessage(payload);
      const created = response?.items?.[0];
      if (!created?.id) throw new Error('Missing task');
      setTask(created);
      setPending(null);
    } catch (requestError) {
      const code = requestError?.response?.status;
      if (!code || code >= 500 || code === 408) {
        setPending(payload);
        setError('Не получили подтверждение. Повторите запрос — вторая задача не появится.');
      } else {
        if (pending && (code === 403 || code === 404)) setRetryBlocked(true);
        setError(({
          401: 'Сеанс истёк. Войдите снова.',
          403: 'Нет доступа к сообщению или задаче.',
          404: 'Исходное сообщение недоступно.',
          409: 'Задача уже изменена. Проверьте список задач.',
        })[code] || 'Проверьте название, исполнителя, проект и срок.');
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  const share = async () => {
    if (lock.current || !task?.id || typeof onShare !== 'function') return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      if (await onShare(task.id, source)) {
        onClose();
      } else {
        setError('Не удалось отправить карточку. Проверьте соединение и доступ участников к задаче.');
      }
    } catch {
      setError('Не удалось отправить карточку. Проверьте соединение и доступ участников к задаче.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => { if (!lock.current) onClose(); }}
      fullWidth
      maxWidth="xs"
      aria-labelledby="chat-create-title"
      PaperProps={{
        sx: {
          m: 1.5,
          width: 'calc(100% - 24px)',
          maxHeight: 'calc(100dvh - 32px)',
          '& .MuiButton-root': { minHeight: '44px !important' },
          '& input': { minWidth: 0, fontSize: { xs: 16, sm: 14 }, minHeight: '0 !important' },
          '& .MuiOutlinedInput-root': { minHeight: 48 },
          '& .MuiAutocomplete-endAdornment button': { minWidth: 36, minHeight: 40 },
        },
      }}
    >
      <DialogTitle id="chat-create-title">{task ? 'Задача создана' : 'Задача из сообщения'}</DialogTitle>
      <DialogContent sx={{ px: { xs: 2, sm: 3 }, overscrollBehavior: 'contain' }}>
        {task ? (
          <Stack spacing={1} role="status" sx={{ pt: 1.5 }}>
            <Chip size="small" color="primary" variant="outlined" label={getStatusMeta(task.status)[0]} sx={{ alignSelf: 'flex-start' }} />
            <Typography variant="subtitle1" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{task.title}</Typography>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>Исполнитель: {getTaskAssignee(task)}</Typography>
            {task.due_at ? <Typography variant="body2">Срок: {new Date(task.due_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</Typography> : null}
            <Typography variant="body2" color="text.secondary">Карточка ещё не отправлена в чат.</Typography>
          </Stack>
        ) : (
          <Stack id="message-task-form" component="form" noValidate onSubmit={save} spacing={2} sx={{ pt: 1 }}>
            <TextField
              autoFocus
              required
              inputRef={titleRef}
              label="Название"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              inputProps={{ maxLength: 255 }}
              disabled={frozen}
              error={validated && badTitle}
              helperText={validated && badTitle ? 'Введите не менее трёх символов.' : null}
            />
            <Autocomplete
              disabled={frozen}
              options={assigneeOptions}
              filterOptions={(options) => options}
              getOptionLabel={personLabel}
              isOptionEqualToValue={(option, value) => option.id === value.id}
              inputValue={personInput}
              value={assignee}
              loading={peopleLoading}
              loadingText="Поиск…"
              onChange={(_, value) => {
                setAssignee(value);
                setPersonInput(personLabel(value));
                setQuery('');
              }}
              onInputChange={(_, value, reason) => {
                if (reason !== 'input') return;
                setPersonInput(value);
                setQuery(value);
                setAssignee(null);
              }}
              noOptionsText="Исполнители не найдены"
              renderInput={(params) => (
                <TextField
                  {...params}
                  inputRef={personRef}
                  label="Исполнитель"
                  required
                  error={validated && !assignee}
                  helperText={validated && !assignee ? 'Выберите исполнителя.' : null}
                />
              )}
            />
            <Autocomplete
              disabled={frozen || loading}
              loading={loading}
              options={projects}
              getOptionLabel={(option) => option.name || ''}
              isOptionEqualToValue={(option, value) => option.id === value.id}
              inputValue={projectInput}
              value={project}
              onChange={(_, value) => {
                projectEdited.current = true;
                setProject(value);
                setProjectInput(value?.name || '');
              }}
              onInputChange={(_, value, reason) => {
                if (reason !== 'input') return;
                projectEdited.current = true;
                setProjectInput(value);
                setProject(null);
              }}
              noOptionsText="Нет доступных проектов"
              renderInput={(params) => (
                <TextField
                  {...params}
                  inputRef={projectRef}
                  label="Проект"
                  required
                  error={validated && !project}
                  helperText={validated && !project ? 'Выберите проект.' : null}
                />
              )}
            />
            <TextField
              type="datetime-local"
              inputRef={dueRef}
              label="Срок"
              disabled={frozen}
              value={due}
              onChange={(event) => setDue(event.target.value)}
              InputLabelProps={{ shrink: true }}
              error={validated && invalidDue}
              helperText={validated && invalidDue ? 'Проверьте дату и время.' : null}
            />
            <Typography variant="body2" color="text.secondary">
              В описание попадёт только ссылка на сообщение. Текст и файлы останутся в чате.
            </Typography>
            {(loadError || peopleError) ? (
              <Alert severity="error" action={<Button onClick={() => setRound((value) => value + 1)}>Повторить</Button>}>
                Не удалось загрузить список.
              </Alert>
            ) : null}
          </Stack>
        )}
        {error ? <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert> : null}
      </DialogContent>
      <DialogActions
        disableSpacing
        sx={{
          gap: 1,
          px: 2,
          pb: 2,
          ...(task ? {
            display: 'grid',
            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
            '& .MuiButton-outlined, & .MuiButton-contained': { gridColumn: { xs: '1 / -1', sm: onShare ? 'auto' : '1 / -1' } },
            '& .MuiButton-root': { minWidth: 0, px: 0.5 },
          } : {}),
        }}
      >
        {task ? <Button autoFocus disabled={busy} onClick={onSource}>К сообщению</Button> : null}
        <Button disabled={busy} onClick={onClose}>{task || pending ? 'Закрыть' : 'Отмена'}</Button>
        {task && onShare ? <Button variant="outlined" disabled={busy} onClick={share}>Отправить в чат</Button> : null}
        {task ? (
          <Button variant="contained" disabled={busy} onClick={() => onOpenTask(task.id)}>Открыть задачу</Button>
        ) : retryBlocked ? null : (
          <Button
            variant="contained"
            type="submit"
            form="message-task-form"
            disabled={busy || loading}
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {pending ? 'Повторить' : 'Создать'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

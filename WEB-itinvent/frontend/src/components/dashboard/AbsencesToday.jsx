import { useEffect, useMemo, useState } from 'react';
import { Alert, Box, Button, ButtonBase, Dialog, DialogContent, DialogTitle, IconButton, LinearProgress, Stack, TextField, Typography } from '@mui/material';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import { useAuth } from '../../contexts/AuthContext';
import { listDayAbsences } from '../../api/hubAbsences';
import { docflowAPI } from '../../api/docflow';

const normalize = text => String(text || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('ru-RU');
const list = value => Array.isArray(value) ? value : [];
const dayPart = value => String(value || '').slice(0, 10);
const shortDate = date => date ? date.split('-').reverse().slice(0, 2).join('.') : '';
const source = item => item.source === 'zup' ? 'ЗУП' : item.source === 'docflow' ? 'Документооборот' : 'HUB';
const reason = item => item.kind_label || item.label || item.kind || 'Отсутствие';

function groupPeople(items, day) {
  const people = new Map();
  for (const item of items) {
    if (!item?.display_name || (item.starts_on && dayPart(item.starts_on) > day)
      || (item.ends_on && dayPart(item.ends_on) < day)) continue;
    const name = normalize(item.display_name);
    const code = String(item.employee_code || '').trim();
    const key = code ? 'id:' + code : 'name:' + name + ':' + normalize(item.department);
    if (!people.has(key)) people.set(key, { key, name: item.display_name, records: [] });
    const records = people.get(key).records;
    if (!records.some(row => row.source === item.source && row.starts_on === item.starts_on
      && row.ends_on === item.ends_on && reason(row) === reason(item) && row.comment === item.comment
      && row.will_handle_tasks === item.will_handle_tasks)) records.push(item);
  }
  return [...people.values()];
}

function PersonRow({ person, onClick, expanded }) {
  const item = person.records[0];
  const initials = person.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('');
  const label = reason(item);
  return (
    <ButtonBase onClick={onClick} aria-expanded={expanded}
      sx={{ width: '100%', gap: 1, py: 0.75, px: 0.5, minHeight: 48, textAlign: 'left', borderRadius: '6px',
        '&:hover': { bgcolor: 'action.hover' }, '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
      <Box sx={{ width: 31, height: 31, display: 'grid', placeItems: 'center', borderRadius: '50%',
        bgcolor: 'action.selected', color: 'text.primary', fontSize: 12, fontWeight: 700 }}>{initials}</Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="body2" fontWeight={700} noWrap title={person.name}>{person.name}</Typography>
        <Typography variant="caption" component="div" color="text.secondary" noWrap title={label}>
          {[/отпуск/i.test(label) ? 'Отпуск' : label, item.department || source(item)].join(' · ')}
        </Typography>
      </Box>
      {item.ends_on && <Typography variant="caption" color="text.secondary">по {shortDate(item.ends_on)}</Typography>}
      <ChevronRightRoundedIcon fontSize="small" sx={{ color: 'text.secondary', transform: expanded ? 'rotate(90deg)' : 'none' }} />
    </ButtonBase>
  );
}

function Details({ records }) {
  return records.map((item, index) => (
    <Stack key={index} spacing={0.25} sx={{ px: 1.5, py: 1, bgcolor: 'action.hover', overflowWrap: 'anywhere' }}>
      <Typography variant="body2" fontWeight={700}>{reason(item)}</Typography>
      <Typography variant="caption">{[source(item), item.department, [item.starts_on, item.ends_on]
        .filter(Boolean).map(d => dayPart(d).split('-').reverse().join('.')).join(' — ')].filter(Boolean).join(' · ')}</Typography>
      {item.comment && <Typography variant="body2">{item.comment}</Typography>}
      {typeof item.will_handle_tasks === 'boolean' && <Typography variant="caption">
        {item.will_handle_tasks ? 'Будет разбирать задачи' : 'Не будет разбирать задачи'}
      </Typography>}
      {item.matching_status === 'unresolved' && <Typography variant="caption">Связь с адресной книгой не подтверждена</Typography>}
      {!!item.differences?.length && <Typography variant="caption" color="warning.main">Данные отличаются от ЗУП</Typography>}
    </Stack>
  ));
}

function Directory({ day, preview, selected, close }) {
  const { hasPermission } = useAuth();
  const allowed = hasPermission('docflow.read') && hasPermission('address_book.read');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(selected);
  const [hub, setHub] = useState(null);
  const [docs, setDocs] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setHub(null);
    setDocs(null);
    listDayAbsences(day, signal).then(result => {
      if (!signal.aborted) setHub(result);
    }).catch(() => { if (!signal.aborted) setHub({ error: true }); });
    if (allowed) docflowAPI.listAbsences({ signal }).then(result => {
      if (!signal.aborted) setDocs(result);
    }).catch(error => {
      if (!signal.aborted) setDocs({ error: error.response?.data?.detail?.code || 'unavailable' });
    });
    return () => controller.abort();
  }, [day, allowed, attempt]);

  const people = useMemo(() => groupPeople([
    ...(!hub || hub.error ? preview : [
      ...list(hub.zup_items).map(item => ({ ...item, source: 'zup' })), ...list(hub.items),
    ]),
    ...(allowed ? list(docs?.items).map(item => ({ ...item, source: 'docflow' })) : []),
  ], day), [day, hub, docs, preview, allowed]);
  const filtered = people.filter(person => person.records.some(item =>
    normalize([item.display_name, item.department, reason(item), source(item)].join(' ')).includes(normalize(query))));
  const loading = !hub || (allowed && !docs);
  const retry = <Button onClick={() => setAttempt(n => n + 1)}>Повторить</Button>;
  return (
    <Dialog open onClose={close} fullWidth maxWidth="sm" aria-labelledby="absence-title"
      PaperProps={{ sx: { borderRadius: '10px', maxHeight: 'min(680px, 85dvh)', m: 1, width: 'calc(100% - 16px)' } }}>
      <DialogTitle id="absence-title" sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', py: 1 }}>
        Отсутствуют сегодня
        <IconButton aria-label="Закрыть" onClick={close}><CloseRoundedIcon /></IconButton>
      </DialogTitle>
      <Box sx={{ px: 2, pb: 1 }}>
        <TextField autoFocus size="small" fullWidth label="Фамилия, отдел или причина" value={query} onChange={event => setQuery(event.target.value)} />
      </Box>
      {loading && <LinearProgress aria-label="Загружаем отсутствия" />}
      <DialogContent dividers sx={{ px: 1.5, py: 0.5, minHeight: 140 }}>
        {hub?.error && <Alert severity="info" action={retry}>Доступна только сводка ЗУП и HUB.</Alert>}
        {allowed && docs?.error && <Alert severity="info" action={retry}>
          {docs.error === 'DOCFLOW_CREDENTIALS_REQUIRED' ? 'Подключите 1С в разделе «Документооборот».' : 'Отсутствия Документооборота недоступны.'}
        </Alert>}
        {allowed && docs?.zup_comparison === 'unavailable' && <Alert severity="info">Сравнение с ЗУП недоступно.</Alert>}
        {filtered.map(person => (
          <Box key={person.key} sx={{ borderBottom: 1, borderColor: 'divider' }}>
            <PersonRow person={person} expanded={expanded === person.key}
              onClick={() => setExpanded(current => current === person.key ? '' : person.key)} />
            {expanded === person.key && <Details records={person.records} />}
          </Box>
        ))}
        {!loading && !filtered.length && <Typography sx={{ p: 2 }} color="text.secondary">
          {query ? 'Совпадений нет' : 'Нет записей в доступных источниках'}
        </Typography>}
      </DialogContent>
    </Dialog>
  );
}

export default function AbsencesToday({ data }) {
  const [selected, setSelected] = useState(null);
  const day = dayPart(data?.on) || new Date().toLocaleDateString('sv-SE');
  const items = list(data?.items);
  const people = groupPeople(items, day);
  return (
    <Stack>
      {people.slice(0, 3).map(person => (
        <PersonRow key={person.key} person={person} onClick={() => setSelected(person.key)} />
      ))}
      {!people.length && <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>Нет записей ЗУП и HUB</Typography>}
      <Button size="small" sx={{ alignSelf: 'flex-start', mt: 0.5 }} endIcon={<ChevronRightRoundedIcon />} onClick={() => setSelected('')}>
        Все отсутствия
      </Button>
      {selected !== null && <Directory key={day} day={day} preview={items} selected={selected} close={() => setSelected(null)} />}
    </Stack>
  );
}

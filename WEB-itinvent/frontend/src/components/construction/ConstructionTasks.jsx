import { useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Alert, Box, Button, Chip, LinearProgress, Menu, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import { projectTitle, SCROLL_PANE_SX } from './constructionShared';
import { projectId } from './useConstructionTasks';

const states = [
  ['active', 'Активные'], ['new', 'Назначены'], ['in_progress', 'В работе'],
  ['review', 'На проверке'], ['overdue', 'Просрочены'], ['done', 'Выполнены'], ['all', 'Все'],
];
const labels = { new: 'Назначена', in_progress: 'В работе', review: 'На проверке', done: 'Выполнена' };
const tones = { new: 'default', in_progress: 'info', review: 'warning', done: 'success' };
const matches = (task, state) => {
  if (state === 'active') return task.status !== 'done';
  if (state === 'overdue') return task.is_overdue;
  return state === 'all' || task.status === state;
};
const people = task => task.assignees?.length ? task.assignees : [
  { user_id: task.assignee_user_id, full_name: task.assignee_full_name || task.assignee_username },
];
const deadline = value => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' }) : 'Без срока';

function Choice({ label, all, value, options, onChange }) {
  return (
    <TextField select size="small" label={label} value={options.has(value) ? value : ''}
      onChange={event => onChange(event.target.value)} InputLabelProps={{ shrink: true }}
      SelectProps={{ displayEmpty: true }} sx={{ flex: '1 1 190px', minWidth: 0 }}>
      <MenuItem value="">{all}</MenuItem>
      {[...options].map(([key, name]) => <MenuItem key={key} value={key}>{name}</MenuItem>)}
    </TextField>
  );
}

export default function ConstructionTasks({ groups, feed, site = false }) {
  const [anchor, setAnchor] = useState(null);
  const [project, setProject] = useState('');
  const [employee, setEmployee] = useState('');
  const [department, setDepartment] = useState('');
  const [state, setState] = useState('active');
  const [limit, setLimit] = useState(50);
  const projects = new Map(groups.map(g => [projectId(g), projectTitle(g)]));
  const { items = [], loading, error, partial, canCreate, refresh } = feed;
  const employees = new Map();
  const departments = new Map();
  items.forEach(task => {
    people(task).forEach(p => { if (p.user_id) employees.set(String(p.user_id), p.full_name || p.username); });
    if (task.department_id) departments.set(String(task.department_id), task.department_name);
  });
  const selected = site ? (projects.has(project) ? project : '') : projects.keys().next().value;
  const filtered = items.filter(task =>
    (!selected || task.project_id === selected) &&
    (!employees.has(employee) || people(task).some(p => String(p.user_id) === employee)) &&
    (!departments.has(department) || String(task.department_id) === department));
  const rows = filtered.filter(t => matches(t, state)).sort((a, b) =>
    Number(b.is_overdue) - Number(a.is_overdue) ||
    (Date.parse(a.due_at) || Infinity) - (Date.parse(b.due_at) || Infinity));
  const columns = 'minmax(230px,2.4fr) minmax(140px,1.3fr) minmax(140px,1.25fr) 116px 125px 20px';
  const reset = () => { setProject(''); setDepartment(''); setEmployee(''); setState('all'); };
  return (
    <Box component="section" aria-label="Задачи HUB" sx={{ ...SCROLL_PANE_SX, pb: 2, pt: 0.6 }}>
      <Stack spacing={2}>
        <Stack direction="row" useFlexGap flexWrap="wrap" alignItems="center" justifyContent="space-between" gap={1}>
          <Box>
            <Typography variant="h6" component="h2" fontWeight={700}>{site ? 'Задачи площадки' : 'Задачи проекта'}</Typography>
            <Typography variant="body2" color="text.secondary">
              {site ? 'Поручения по проектам площадки' : projects.get(selected)} · Только доступные вам
            </Typography>
          </Box>
          {canCreate && projects.size > 0 && (
            <Stack direction="row" spacing={1}>
              {selected && <Button component={RouterLink} to={'/tasks?task_project=' + encodeURIComponent(selected)} sx={{ textTransform: 'none' }}>В раздел задач</Button>}
              <Button {...(selected ? { component: RouterLink, to: '/tasks', state: { openCreate: true, constructionProjectId: selected } }
                : { onClick: event => setAnchor(event.currentTarget), 'aria-haspopup': 'menu' })}
                variant="contained" disableElevation startIcon={<AddRoundedIcon />} sx={{ textTransform: 'none' }}>
                Поставить задачу
              </Button>
              <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={() => setAnchor(null)}>
                {[...projects].map(([id, name]) => (
                  <MenuItem key={id} component={RouterLink} to="/tasks" state={{ openCreate: true, constructionProjectId: id }}>
                    {name}
                  </MenuItem>
                ))}
              </Menu>
            </Stack>
          )}
        </Stack>
        {loading && <LinearProgress />}
        {error && <Alert severity="warning" action={<Button onClick={refresh}>Повторить</Button>}>Не удалось загрузить задачи HUB</Alert>}
        {partial && <Alert severity="warning">Загружена часть задач. Счётчики относятся к показанной выборке.</Alert>}
        {feed.items && <>
          <Stack direction="row" gap={1.5} useFlexGap flexWrap="wrap">
            {site && <Choice label="Проект" all="Все проекты" options={projects} value={project} onChange={setProject} />}
            <Choice label="Исполнитель" all="Все исполнители" options={employees} value={employee} onChange={setEmployee} />
            <Choice label="Отдел" all="Все отделы" options={departments} value={department} onChange={setDepartment} />
          </Stack>
          <Stack direction="row" gap={0.75} useFlexGap flexWrap="wrap">
            {states.map(([key, name]) => (
              <Chip key={key} clickable aria-pressed={key === state} onClick={() => setState(key)}
                label={name + ' · ' + filtered.filter(t => matches(t, key)).length}
                variant={key === state ? 'filled' : 'outlined'}
                color={key === 'overdue' && filtered.some(t => t.is_overdue) ? 'error' : key === state ? 'primary' : 'default'}
                sx={{ fontWeight: key === state ? 700 : 500 }} />
            ))}
          </Stack>
          <Paper variant="outlined" sx={{ overflow: 'hidden' }}>
            <Box sx={{ display: { xs: 'none', lg: 'grid' }, gridTemplateColumns: columns, gap: 1.5, px: 2, py: 1.2, bgcolor: 'action.hover' }}>
              {['Задача', 'Исполнитель', 'Постановщик', 'Срок', 'Статус'].map(text =>
                <Typography key={text} variant="caption" color="text.secondary" fontWeight={600}>{text}</Typography>)}
            </Box>
            {rows.slice(0, limit).map(task => (
              <Box key={task.id} component={RouterLink} to={'/tasks?task=' + encodeURIComponent(task.id)}
                sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr auto', lg: columns }, color: 'inherit',
                  textDecoration: 'none', gap: { xs: 0.8, lg: 1.5 }, px: 2, py: 1.6, alignItems: 'center',
                  borderTop: 1, borderColor: 'divider', overflowWrap: 'anywhere',
                  '&:hover': { bgcolor: 'action.hover' }, '&:focus-visible': { outline: '2px solid', outlineOffset: -2 } }}>
                <Box sx={{ gridColumn: { xs: '1/-1', lg: 'auto' } }}>
                  <Typography variant="body1" fontWeight={600}>{task.title}</Typography>
                  {site && <Typography variant="caption" color="text.secondary">{projects.get(task.project_id)}</Typography>}
                </Box>
                <Box sx={{ gridColumn: { xs: '1/-1', lg: 'auto' } }}>
                  <Typography variant="body2"><Box component="span" sx={{ display: { lg: 'none' } }}>Исполняет · </Box>
                    {people(task).map(p => p.full_name || p.username).join(', ') || 'Не назначен'}</Typography>
                  {task.department_name && <Typography variant="caption" color="text.secondary">{task.department_name}</Typography>}
                </Box>
                <Typography variant="body2" color="text.secondary" sx={{ gridColumn: { xs: '1/-1', lg: 'auto' } }}>
                  <Box component="span" sx={{ display: { lg: 'none' } }}>Поставил · </Box>
                  {task.created_by_full_name || task.created_by_username || '—'}
                </Typography>
                <Box color={task.is_overdue ? 'error.main' : 'text.primary'}>
                  <Typography variant="body2">{deadline(task.due_at)}</Typography>
                  {task.is_overdue && <Typography variant="caption">Просрочена</Typography>}
                </Box>
                <Chip size="small" variant="outlined" color={tones[task.status] || 'default'} label={labels[task.status] || task.status} sx={{ justifySelf: 'start' }} />
                <ArrowForwardRoundedIcon sx={{ display: { xs: 'none', lg: 'block' }, fontSize: 17, color: 'text.secondary' }} />
              </Box>
            ))}
            {!rows.length && <Box sx={{ p: 4, textAlign: 'center' }}>
              <Typography>{items.length ? 'По этим условиям задач нет' : 'Доступных задач пока нет'}</Typography>
              {!!items.length && <Button onClick={reset}>Показать все</Button>}
            </Box>}
          </Paper>
          {limit < rows.length && <Button onClick={() => setLimit(n => n + 50)}>Показать ещё</Button>}
        </>}
      </Stack>
    </Box>
  );
}

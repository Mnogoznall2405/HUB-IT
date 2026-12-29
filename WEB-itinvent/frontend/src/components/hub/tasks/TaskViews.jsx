import { useState } from 'react';
import { Alert, Box, LinearProgress, useTheme } from '@mui/material';
import CalendarMonthOutlined from '@mui/icons-material/CalendarMonthOutlined';
import ChatBubbleOutline from '@mui/icons-material/ChatBubbleOutline';
import FlagOutlined from '@mui/icons-material/FlagOutlined';
import { taskPerspective } from '../../dashboard/taskPerspective';
import OverflowMenu from '../../common/OverflowMenu';
import { formatTaskAssigneesSummary } from '../../../pages/tasks/taskUserUtils';
import { formatDateTime, formatShortDate, getInitials } from '../../../pages/tasks/taskFormatters';
import { KANBAN_COLUMNS } from '../../../pages/tasks/taskConstants';
import { buildDeadlineBuckets, startOfLocalDay, toLocalDateKey, toLocalDateTimeInput } from '../../../pages/tasks/taskViewModes';
import TaskInsights from './TaskInsights';
import './taskViews.css';

const done = t => t?.status === 'done';
const due = t => Date.parse(t.due_at) || Infinity;
const compare = (a,b) => due(a) - due(b);
const status = t => KANBAN_COLUMNS.find(c => c.key === t.status) || KANBAN_COLUMNS[0];
export const late = t => !done(t) && due(t) < Date.now();
const color = t => done(t) ? 'done' : late(t) ? 'late' : 'new';
export const owner = t => formatTaskAssigneesSummary(t, { compact: true });
function role(t, user) {
  const view = taskPerspective(t, user);
  if (view.group === 'mine') return 'Мне выполнить';
  if (+t.created_by_user_id === +user?.id) return 'Я поручил';
  return view.label;
}

export function TaskRows({ items, onOpen, viewer }) {
  const [limit, setLimit] = useState(20);
  if (!items.length) return <p className="tv-empty">Нет задач по выбранным условиям</p>;
  return <>{items.slice(0,limit).map(t => (
    <button className="tv-row" key={t.id} onClick={() => onOpen(t)}>
      <span><strong>{t.title}</strong><small>{t.project_name || 'Без проекта'} · {role(t,viewer)}</small></span>
      <span className={'tv-tag '+status(t).key}>{status(t).label}</span>
      <span>{owner(t)}<small>{t.created_by_full_name && 'От '+t.created_by_full_name}</small></span>
      <span className={color(t)}>{t.due_at ? formatDateTime(t.due_at) : 'Без срока'}{late(t) && <small>Просрочено</small>}</span>
    </button>
  ))}{items.length>limit && <button className="tv-link" onClick={()=>setLimit(n=>n+30)}>Показать ещё · {items.length-limit}</button>}</>;
}

function Deadlines({items,onOpenTask,viewer,canCreateTasks,onCreateWithPreset}) {
  const buckets = buildDeadlineBuckets(items);
  const today = buckets.find(b=>b.key==='today');
  buckets[0].items.push(...today.items.filter(late));
  today.items = today.items.filter(t=>!late(t));
  return buckets.map(b=><details key={b.key} className="tv-box" open={b.items.length>0 && b.key!=='done'}>
    <summary><b className={b.key==='overdue'?'late':''}>{b.label} · {b.items.length}</b></summary>
    {canCreateTasks && b.createDueAt!==null && <button className="tv-link" onClick={()=>onCreateWithPreset({due_at:b.createDueAt})}>+ Добавить задачу</button>}
    <TaskRows items={b.items} onOpen={onOpenTask} viewer={viewer}/>
  </details>);
}

function Board({items,onOpenTask,viewer,getTaskActionMenuItems=()=>[],onTaskMenuSelect,taskDiscussionChatEnabled}) {
  const [drag, setDrag] = useState(null);
  const [notice,setNotice] = useState('');
  const transition = (t,key) => {
    const action = {in_progress: done(t)?'reopen':'start', review:'submit', done:t?.status==='review'?'review':'close'}[key];
    return t && t.status !== key && getTaskActionMenuItems(t).find(a=>a.key===action);
  };
  return <>
    {notice && <Alert severity="info" onClose={()=>setNotice('')}>{notice}</Alert>}
    <div className="tv-board">{KANBAN_COLUMNS.map(col=>{
      const cards = items.filter(t=>t.status===col.key).sort(col.key==='done'?(a,b)=>Date.parse(b.updated_at)-Date.parse(a.updated_at):compare);
      return <section key={col.key} className={'tv-lane '+(drag && transition(drag,col.key)?'allowed':'')}
        onDragOver={e=>{if(drag)e.preventDefault()}} onDrop={e=>{
          e.preventDefault();
          if(!drag)return;
          const action=transition(drag,col.key);
          if(action)onTaskMenuSelect(drag,action.key);
          else if(col.key!==drag.status)setNotice('Переход недоступен. Разрешённые действия есть в меню задачи.');
          setDrag(null);
        }}>
        <h3><span className={col.key}>●</span> {col.label}<small>{cards.length}</small></h3>
        {cards.map(t=>{
          const name=owner(t);
          const actions=getTaskActionMenuItems(t);
          return <article key={t.id} className="tv-box tv-tile" draggable={actions.some(a=>['start','review','submit','close','reopen'].includes(a.key))}
            onDragStart={e=>{e.dataTransfer.setData('application/x-hub-task','move');setDrag(t);setNotice('')}} onDragEnd={()=>setDrag(null)}>
            <button data-task-open-trigger={t.id} className="tv-card" onClick={()=>onOpenTask(t)}>
              <small>{t.project_name || 'Без проекта'} {['high','urgent'].includes(t.priority)&&<FlagOutlined className="late" titleAccess="Высокий приоритет"/>}</small>
              <strong>{t.title}</strong>
              <span className="tv-inline"><i className="tv-person">{getInitials(name)}</i><span>{name}<small>{role(t,viewer)}</small></span></span>
              <span className={'tv-inline '+color(t)}><CalendarMonthOutlined/>{late(t)?'Просрочено · ':''}{t.due_at?formatDateTime(t.due_at):'Без срока'}</span>
            </button>
            <div className="tv-tools"><span className={col.key}>{col.label}</span>
              <span className="tv-spacer"/>
              {taskDiscussionChatEnabled && t.capabilities?.can_open_discussion !== false &&
                <button className="tv-link" aria-label={'Обсуждение · '+t.title} onClick={()=>onOpenTask(t,{view:'discussion'})}><ChatBubbleOutline/></button>}
              <OverflowMenu label={'Действия задачи «'+t.title+'»'} items={actions} onSelect={key=>onTaskMenuSelect(t,key)}/>
            </div>
          </article>;
        })}
        {!cards.length&&<p className="tv-empty">Нет задач</p>}
      </section>
    })}</div>
  </>;
}

const shift = (date, offset) => new Date(date.getFullYear(),date.getMonth(),date.getDate()+offset);
function Schedule({mode,items,onOpenTask,viewer,canCreateTasks,onCreateWithPreset,switcher}) {
  const [week,setWeek] = useState(0);
  const now=new Date();
  const start=shift(now,week*7-((now.getDay()+6)%7));
  const days=Array.from({length:7},(_,i)=>shift(start,i));
  const noDue=items.filter(t=>!done(t)&&!t.due_at);
  const entries = items.filter(t=>t.due_at).sort(compare);
  const rows=entries.map(t=>{
    const end=startOfLocalDay(t.due_at);
    const begin=startOfLocalDay(t.protocol_date?String(t.protocol_date).slice(0,10)+'T00:00':t.created_at);
    const indices=days.flatMap((d,i)=>d>=Math.min(begin,end)&&d<=end?[i]:[]);
    return {t,indices};
  }).filter(r=>r.indices.length);
  const label=d=>d.toLocaleDateString('ru-RU',{day:'numeric',month:'short'});
  return <>
    <div className="tv-tools">
      <button className="tv-button" aria-label="Предыдущая неделя" onClick={()=>setWeek(w=>w-1)}>‹</button>
      <b>{label(start)} — {label(days[6])} {days[6].getFullYear()}</b>
      <button className="tv-button" aria-label="Следующая неделя" onClick={()=>setWeek(w=>w+1)}>›</button>
      <button className="tv-link" onClick={()=>setWeek(0)}>Сегодня</button>
      <span className="tv-spacer"/><span className="late">● Просрочено</span><span className="new">● Открыто</span><span className="done">● Закрыто</span>{switcher}
    </div>
    {mode==='calendar'?<div className="tv-week">{days.map(d=>{
      const tasks=entries.filter(t=>toLocalDateKey(t.due_at)===toLocalDateKey(d));
      return <section key={+d} className={'tv-box tv-date '+(d.toDateString()===now.toDateString()?'current':'')}>
        <div className="tv-tools"><b>{d.toLocaleDateString('ru-RU',{weekday:'short',day:'numeric'})}</b>
          {canCreateTasks&&<button className="tv-link" aria-label={'Добавить · '+label(d)} onClick={()=>onCreateWithPreset({due_at:toLocalDateTimeInput(new Date(new Date(d).setHours(19)))})}>＋</button>}</div>
        {tasks.map(t=><button key={t.id} className={'tv-event '+color(t)} onClick={()=>onOpenTask(t)}>
          {new Date(t.due_at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'})} · {late(t)?'Просрочено':status(t).label}
          <strong>{t.title}</strong><small>{owner(t)}</small></button>)}
        {!tasks.length&&<p className="tv-empty">—</p>}
      </section>;
    })}</div>:<div className="tv-box">
      <div className="tv-timeline"><b>Плановые сроки</b>{days.map(d=><span key={+d} className={d.toDateString()===now.toDateString()?'new':''}>{d.getDate()}</span>)}</div>
      {rows.map(({t,indices})=><button key={t.id} className="tv-timeline" onClick={()=>onOpenTask(t)}>
        <span><strong>{t.title}</strong><small>{owner(t)} · {formatShortDate(t.due_at)} · {late(t)?'Просрочено':status(t).label}</small></span>
        {days.map((d,i)=><span key={+d} style={{gridColumn:i+2}} className={d.toDateString()===now.toDateString()?'current':''}/>)}
        <i className={color(t)} style={{gridColumn:(indices[0]+2)+' / span '+indices.length}}/>
      </button>)}
      {!rows.length&&<p className="tv-empty">На этой неделе задач со сроками нет</p>}
    </div>}
    {noDue.length>0&&<details className="tv-box"><summary>Без срока · {noDue.length}</summary><TaskRows items={noDue} viewer={viewer} onOpen={onOpenTask}/></details>}
  </>;
}

export default function TaskViews(props){
  const {mode,children,items,loading,hasMoreTasks,onLoadMoreTasks,tasksTotal}=props;
  const theme=useTheme();
  const [expanded,setExpanded]=useState(false);
  const alternate={analytics:'Подробный отчёт и Excel',calendar:'Месяц',gantt:'Весь период'}[mode];
  const switcher=alternate&&<button className="tv-link" onClick={()=>setExpanded(v=>!v)}>{expanded?(mode==='analytics'?'К сводке':'Неделя'):alternate}</button>;
  const options={...props,viewer:{id:props.viewerId},switcher};
  const testId=mode==='board'?'tasks-desktop-kanban':'tasks-'+mode+'-view';
  return <Box data-testid={'workspace-'+mode} className={'tv '+theme.palette.mode} sx={{
    '--paper':theme.palette.background.paper,'--line':theme.palette.divider,'--muted':theme.palette.text.secondary,
    '--fill':theme.palette.action.hover,'--ink':theme.palette.text.primary,
  }}>
    {expanded&&<div className="tv-switch">{switcher}</div>}
    {expanded?<div style={{flex:1,minHeight:0}}>{children}</div>:<div data-testid={testId} className="tv-scroll" key={mode}>
      {mode!=='analytics'&&loading&&<LinearProgress/>}
      {mode!=='analytics'&&(hasMoreTasks||tasksTotal>items.length)&&<div className="tv-tools"><small>В представлении · {items.length} из {tasksTotal}</small>
        {hasMoreTasks&&<button className="tv-link" disabled={loading} onClick={()=>onLoadMoreTasks()}>Загрузить ещё</button>}</div>}
      {mode==='analytics'?<TaskInsights switcher={switcher} viewerId={props.viewerId} onOpen={props.onOpenTask} refresh={props.analyticsViewProps?.refreshVersion}/>:
        mode==='board'?<Board {...options}/>:mode==='deadlines'?<Deadlines {...options}/>:<Schedule {...options}/>}
    </div>}
  </Box>;
}

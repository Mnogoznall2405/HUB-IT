import { useEffect, useMemo, useState } from 'react';
import { Alert, LinearProgress } from '@mui/material';
import AutoAwesomeRounded from '@mui/icons-material/AutoAwesomeRounded';
import api from '../../../api/hubTaskAnalytics';
import { formatShortDate, formatDateTime } from '../../../pages/tasks/taskFormatters';
import { KANBAN_COLUMNS } from '../../../pages/tasks/taskConstants';
import { taskPerspective } from '../../dashboard/taskPerspective';
import { TaskRows } from './TaskViews';
import { taskInsights } from './taskInsightsModel';

function Choices({value,set,options}){
  return <div className="tv-seg">{options.map(option=><button key={option} aria-pressed={option===value}
    onClick={()=>set(option)}>{option}</button>)}</div>;
}

function Trend({model,control,inspect,payload}){
  const series=control?['overdue']:['created','closed'];
  const max=Math.max(1,...model.points.flatMap(point=>series.map(key=>point[key]?.length||0)));
  const title=control?'Просрочено на конец дня':'Динамика за период';
  return <section className="tv-box tv-pad">
    <div className="tv-tools"><h3>{title}</h3><span className="tv-spacer"/>
      {control?<small>Сегодня · на {new Date(payload.as_of).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'})}</small>:
      <><span className="new">● Создано</span><span className="done">● Закрыто</span></>}</div>
    <div className="tv-bars">{model.points.map(p=><div key={+p.date}>
      <div>{series.map(k=>{
        const arr=p[k], caption={created:'Создано',closed:'Закрыто',overdue:'Просрочено'}[k]+' · '+formatShortDate(p.date);
        return <button key={k} className={k==='created'?'new':k==='closed'?'done':'late'}
          aria-label={caption+' · '+(arr?.length??'нет истории')} disabled={!arr?.length}
          title={caption+' · '+(arr?.length??'нет истории')} onClick={()=>inspect(caption,arr)}>
          <span style={{height:((arr?.length||0)/max*100)+'%'}}><b>{arr?.length??'—'}</b></span>
        </button>;
      })}</div><small>{p.date.getDate()}</small>
    </div>)}</div>
    <div className="tv-tools tv-foot"><small>{formatShortDate(model.points[0].date)} — {formatShortDate(payload.as_of)}</small>
      {control?<small>{payload.coverage?'История с '+formatDateTime(payload.coverage):'История до запуска журнала недоступна'}</small>:
        <b>{model.created.length===model.closed.length?'Создано и закрыто поровну':model.created.length>model.closed.length?
          'Создано на '+(model.created.length-model.closed.length)+' больше, чем закрыто':'Закрыто на '+(model.closed.length-model.created.length)+' больше, чем создано'}</b>}</div>
  </section>;
}

function Overview({model,inspect}){
  const finished=model.closed.filter(t=>t.due_at);
  const missed=finished.filter(t=>Date.parse(t.completed_at)>Date.parse(t.due_at));
  const groups=KANBAN_COLUMNS.slice(0,3).map(col=>({...col,items:model.active.filter(t=>t.status===col.key)}));
  let offset=0;
  const stops=groups.map(g=>{
    const from=offset;
    offset+=100*g.items.length/(model.active.length||1);
    return 'var(--'+g.key+') '+from+'% '+offset+'%';
  });
  return <section className="tv-box tv-pad">
    <h3>Открытые по статусу</h3>
    <div className="tv-donut"><div style={{background:model.active.length?'conic-gradient('+stops.join(',')+')':'var(--fill)'}}>
      <span>{model.active.length}<small>открыто</small></span></div>
      <section>{groups.map(g=><button key={g.key} onClick={()=>inspect(g.label,g.items)}>
        <span className={g.key}>●</span> {g.label}<b>{g.items.length}</b></button>)}</section>
    </div>
    <div className="tv-tools tv-foot"><small>Закрыто в срок · {finished.length?Math.round(100*(1-missed.length/finished.length))+'%':'—'}</small>
      <button className="tv-link" onClick={()=>inspect('Закрыты с опозданием',missed)}>С опозданием · {missed.length} ›</button></div>
  </section>;
}

function GroupReport({model,team,people,inspect}){
  const groups=new Map();
  for(const t of [...model.active,...model.closed]){
    const keys=team?(t.assignee_user_ids.length?t.assignee_user_ids:[0]):[t.project_id||''];
    for(const id of keys){
      if(!groups.has(id))groups.set(id,{id,name:team?(people[id]||'Без исполнителя'):(t.project_name||'Без проекта'),items:[],open:0,bad:0});
      const g=groups.get(id);
      g.items.push(t);
      if(t.status!=='done')g.open++;
      if(t.is_overdue)g.bad++;
    }
  }
  const rows=[...groups.values()].sort((a,b)=>b.bad-a.bad||b.open-a.open||b.items.length-a.items.length);
  const max=Math.max(1,...rows.map(g=>g.open));
  return <section className="tv-box">
    <div className="tv-group"><b>{team?'Исполнитель':'Проект'}</b><small>Из открытых</small><span>Открыто</span><span>Просрочено</span><span>Закрыто за период</span></div>
    {rows.map(g=><button className="tv-group" key={g.id} onClick={()=>inspect(g.name,g.items)}>
      <b>{g.name}</b><span className="tv-meter"><i style={{width:100*g.bad/max+'%'}}/><i style={{width:100*(g.open-g.bad)/max+'%'}}/></span>
      <span>{g.open}</span><span className={g.bad?'late':''}>{g.bad}</span><span>{g.items.length-g.open}</span>
    </button>)}
    {!rows.length&&<p className="tv-empty">Нет данных по выборке</p>}
    {team&&<small className="tv-pad">Совместные задачи учитываются у каждого исполнителя.</small>}
  </section>;
}

function Advice({model,viewer,onOpen}){
  const tasks=model.attention.filter(t=>t.assignee_user_ids.includes(viewer.id)||t.created_by_user_id===viewer.id||t.controller_user_id===viewer.id);
  return <section className="tv-box tv-pad tv-advice">
    <h3><AutoAwesomeRounded/> HUB Ассистент · на сегодня</h3>
    {tasks.slice(0,3).map(t=><button key={t.id} onClick={()=>onOpen(t)}>
      <b>{t.title} ↗</b><small>{taskPerspective(t,viewer).hint}</small>
    </button>)}
    {!tasks.length&&<p className="tv-empty">У вас нет просроченных задач и сроков на сегодня в этой выборке.</p>}
  </section>;
}

function Changes({model,inspect,onOpen}){
  const [cap,setCap]=useState(12);
  return <section className="tv-box">
    <div className="tv-tools tv-pad"><h3>Изменения сроков · {model.movements.length}</h3><span className="tv-spacer"/>
      <button className="tv-link" onClick={()=>inspect('Переносы',model.shifted)}>Задач · {model.shifted.length}</button>
      <button className="tv-button" onClick={()=>inspect('Повторные переносы',model.repeated)}>Повторно · {model.repeated.length}</button>
    </div>
    {model.movements.slice(0,cap).map((e,i)=>{
      const task=model.byId.get(e.task_id);
      return <button className="tv-change" key={i} onClick={()=>onOpen(task)}>
        <span><strong>{task.title}</strong><small>{e.reason||'Причина не указана'}</small></span>
        <span>{e.actor_name||'Сотрудник № '+e.actor_id}<small>Автор переноса</small></span>
        <span>{formatDateTime(e.previous_due)} → {formatDateTime(e.next_due)}<small>Изменено {formatDateTime(e.changed_at)}</small></span>
      </button>;
    })}
    {model.movements.length>cap&&<button className="tv-link" onClick={()=>setCap(n=>n+20)}>Показать ещё</button>}
    {!model.movements.length&&<p className="tv-empty">В журнале нет переносов за этот период.</p>}
  </section>;
}

function Dashboard({payload,onOpen,switcher}){
  const [tab,setTab]=useState('Обзор');
  const [period,setPeriod]=useState('7 дней');
  const [project,setProject]=useState('*');
  const [role,setRole]=useState('Все задачи');
  const [picked,setSelection]=useState(null);
  const selection=picked?.source===payload?picked:null;
  const [query,setQuery]=useState('');
  const viewer={id:payload.viewer};
  const items=useMemo(()=>payload.items.map(t=>({...t,
    is_overdue:t.status!=='done'&&Date.parse(t.due_at)<Date.parse(payload.as_of),
    assignees:t.assignee_user_ids.map(id=>({user_id:id,full_name:payload.people[id]||'Сотрудник № '+id})),
    created_by_full_name:payload.people[t.created_by_user_id],
  })),[payload]);
  const projects=useMemo(()=>new Map(items.map(t=>[t.project_id||'',t.project_name||'Без проекта'])),[items]);
  const model=useMemo(()=>{
    const selected=items.filter(t=>(project==='*'||(t.project_id||'')===project)
      &&(role==='Все задачи'||(role==='Исполняю'?t.assignee_user_ids.includes(payload.viewer):t.created_by_user_id===payload.viewer))
      &&[t.title,t.project_name,t.created_by_full_name,...t.assignees.map(a=>a.full_name)].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
    return taskInsights(payload,selected,parseInt(period,10));
  },[items,payload,period,project,role,query]);
  function inspect(title,rows){
    setSelection({title,rows,source:payload});
  }
  const control=tab==='Контроль';
  const advice=<Advice model={model} viewer={viewer} onOpen={onOpen}/>;
  if(selection)return <section className="tv-box">
    <div className="tv-tools tv-pad"><button className="tv-link" onClick={()=>setSelection(null)}>← {tab}</button>
      <h3>{selection.title} · {selection.rows.length}</h3><small>Текущие сроки и статусы</small></div>
    <TaskRows items={selection.rows} viewer={viewer} onOpen={onOpen}/>
  </section>;
  return <>
    {payload.truncated&&<Alert severity="warning">Достигнут лимит в 5 000 задач. Итоги неполные.</Alert>}
    <div className="tv-tools tv-box tv-filters">
      <Choices value={role} set={setRole} options={['Все задачи','Исполняю','Я поручил']}/>
      <span className="tv-spacer"/>
      <input type="search" aria-label="Поиск по аналитике" placeholder="Задача или сотрудник" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="Проект" value={project} onChange={e=>setProject(e.target.value)}>
        <option value="*">Все проекты</option>{[...projects].map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select>{switcher}
    </div>
    <div className="tv-tools">
      <Choices value={tab} set={setTab} options={['Обзор','Команда','Проекты','Контроль']}/><span className="tv-spacer"/>
      <small>Данные на {formatDateTime(payload.as_of)}</small>
      <Choices value={period} set={setPeriod} options={['7 дней','14 дней']}/>
    </div>
    <div className="tv-box tv-metrics">{[
      ['Открыто',model.active,'Сейчас'],['Просрочено',model.overdue,'Из открытых'],['Создано',model.created,'За '+period],['Закрыто',model.closed,'За '+period+' · без возвращённых'],
    ].map(([label,rows,subtitle])=><button key={label} onClick={()=>inspect(label,rows)}>
      {label}<b className={label==='Просрочено'?'late':''}>{rows.length}</b><small>{subtitle}</small></button>)}</div>
    {tab==='Обзор'||control?<div className="tv-duo"><Trend {...{model,control,inspect,payload}}/>
      {control?advice:<Overview {...{model,inspect}}/>}</div>:<GroupReport model={model} team={tab==='Команда'} people={payload.people} inspect={inspect}/>}
    {control?<Changes {...{model,inspect,onOpen}}/>:<>{advice}<section className="tv-box">
      <div className="tv-tools tv-pad"><h3>Требуют внимания · {model.attention.length}</h3>
        <button className="tv-link" onClick={()=>inspect('Требуют внимания',model.attention)}>Смотреть все ›</button></div>
      <TaskRows items={model.attention.slice(0,4)} viewer={viewer} onOpen={onOpen}/>
    </section></>}
  </>;
}

export default function TaskInsights({refresh,onOpen,switcher,viewerId}){
  const [payload,setPayload]=useState(null);
  const [failed,setFailed]=useState(false);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setFailed(false);
    api.getTaskControl(controller.signal).then(result=>{
      if(!Array.isArray(result?.items)||!result.as_of||Number(result.viewer)!==Number(viewerId))throw new Error('Invalid snapshot');
      if(!controller.signal.aborted)setPayload(result);
    }).catch(()=>{if(!controller.signal.aborted){setPayload(null);setFailed(true)}});
    return ()=>controller.abort();
  },[refresh,retry,viewerId]);
  if(failed)return <Alert severity="error" action={<button className="tv-link" onClick={()=>setRetry(n=>n+1)}>Повторить</button>}>Не удалось загрузить аналитику задач.</Alert>;
  if(!payload)return <LinearProgress/>;
  return <Dashboard payload={payload} onOpen={onOpen} switcher={switcher}/>;
}

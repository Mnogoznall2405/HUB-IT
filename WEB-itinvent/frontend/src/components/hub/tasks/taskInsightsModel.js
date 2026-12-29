import { startOfLocalDay } from '../../../pages/tasks/taskViewModes';

// Snapshots use local end-of-day, reversing only the changes newer than that instant.
// Unknown days before the ledger started are gaps, never zeroes.
export function taskInsights(payload, selected, days) {
  const now = Date.parse(payload.as_of);
  const day = startOfLocalDay(payload.as_of);
  const dates = Array.from({length:days},(_,index) =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate() + index - days + 1));
  const first = +dates[0];
  const byId = new Map(selected.map(task=>[task.id,task]));
  const events = payload.changes.filter(e=>byId.has(e.task_id)).sort((a,b)=>Date.parse(b.changed_at)-Date.parse(a.changed_at));
  const movements = events.filter(e=>e.previous_due && e.next_due &&
    Date.parse(e.previous_due)!==Date.parse(e.next_due) && Date.parse(e.changed_at)>=first);
  const counts = new Map();
  movements.forEach(e=>counts.set(e.task_id,(counts.get(e.task_id)||0)+1));
  const deadlines = new Map(selected.map(t=>[t.id,t.due_at]));
  const states = new Map(selected.map(t=>[t.id,t.status]));
  const transitions = payload.transitions.filter(e=>byId.has(e.task_id)).sort((a,b)=>Date.parse(b.changed_at)-Date.parse(a.changed_at));
  let ei=0, si=0;
  const points = [];
  for(let i=days-1;i>=0;i--){
    const end = i===days-1?now:+dates[i+1]-1;
    while(ei<events.length && Date.parse(events[ei].changed_at)>end){
      const e=events[ei++];
      deadlines.set(e.task_id,e.previous_due);
    }
    while(si<transitions.length && Date.parse(transitions[si].changed_at)>end){
      const e=transitions[si++];
      states.set(e.task_id,e.old_status);
    }
    const known=i===days-1 || end>=Date.parse(payload.coverage);
    const from = +dates[i];
    points.unshift({
      date:dates[i],
      overdue:known?selected.filter(t=>Date.parse(t.created_at)<=end && states.get(t.id)!=='done' && Date.parse(deadlines.get(t.id))<end):null,
      created:selected.filter(t=>Date.parse(t.created_at)>=from && Date.parse(t.created_at)<=end),
      closed:selected.filter(t=>t.status==='done' && Date.parse(t.completed_at)>=from && Date.parse(t.completed_at)<=end),
    });
  }
  const active=selected.filter(t=>t.status!=='done');
  const overdue=points.at(-1).overdue;
  const attention=active.filter(t=>Date.parse(t.due_at)<+new Date(day.getFullYear(),day.getMonth(),day.getDate()+1))
    .sort((a,b)=>Date.parse(a.due_at)-Date.parse(b.due_at));
  return {points,active,overdue,attention,byId,movements,
    shifted:selected.filter(t=>counts.has(t.id)),repeated:selected.filter(t=>counts.get(t.id)>1),
    created:points.flatMap(p=>p.created),closed:points.flatMap(p=>p.closed)};
}

import type {Harness} from './harness.ts';
/** D65 summary only. Callers retain their own route/operator authorization. */
export function projectSummary(h:Harness) {
  return h.db.all<{slug:string;name:string;lead_id:number|null;status:string;health:string;now:string}>(
    'SELECT slug,name,lead_id,status,health,now FROM projects ORDER BY slug').map(project=>{
    if(!['active','paused','complete'].includes(project.status)||!['green','amber','red'].includes(project.health))throw Error('Project summary unavailable');
    return {slug:project.slug,name:project.name,lead:project.lead_id===null?null:h.staff(project.lead_id).handle,
      status:project.status,health:project.health,now:project.now};
  });
}

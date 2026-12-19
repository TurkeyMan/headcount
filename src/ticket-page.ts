// Opt-in Tickets query. Uses only the already-bound single-home Harness/DB;
// this does not establish a future company/principal authorization boundary.
import {createHmac,randomBytes,timingSafeEqual,createHash} from 'node:crypto';
import {Harness,HarnessError,TICKET_STATUSES} from './harness.ts';
import type {Ticket} from './harness.ts';
const ticketStates: readonly string[] = TICKET_STATUSES;
const rank="CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END";
type Key=[number,string,number,number];
const keyOf=(t:Ticket):Key=>[t.due_at==null?1:0,t.due_at||'',({urgent:0,high:1,normal:2} as Record<string,number>)[t.priority]??3,t.id];
const invalid=()=>new HarnessError('Invalid or obsolete Tickets cursor; refresh results.');
export function createTicketPageQuery<T=Ticket>(h:Harness,principalId:number,summarize:(ticket:Ticket)=>T=((ticket:Ticket)=>ticket as unknown as T),secret:Buffer=randomBytes(32)) {
  h.staff(principalId); // Existing server-bound actor; no new per-ticket ACL is inferred.
  const sign=(body:string)=>createHmac('sha256',secret).update(body).digest();
  return (params:URLSearchParams)=>{
    const states=[...new Set(params.getAll('state'))].sort(),tags=[...new Set(params.getAll('tag'))].sort();
    if(states.some(s=>!ticketStates.includes(s)))throw new HarnessError('Unsupported ticket state.');
    if(tags.length>50||tags.some(t=>!t||t.length>128||/[\x00-\x1f]/.test(t)))throw new HarnessError('Invalid ticket tags.');
    const rawLimit=params.get('limit');const limit=rawLimit==null?200:Number(rawLimit);
    if(!Number.isInteger(limit)||limit<1||limit>200)throw new HarnessError('Ticket page limit must be an integer from 1 to 200.');
    const project=params.get('project')?h.project(params.get('project')!):null;
    const fingerprint=createHash('sha256').update(JSON.stringify({states,tags,project:project?.id??null,limit,principalId})).digest('hex');
    let after:Key|null=null;const cursor=params.get('cursor');
    if(cursor){
      if(cursor.length>2048||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor))throw invalid();
      try{
        const [body,signature]=cursor.split('.'),given=Buffer.from(signature,'base64url'),expected=sign(body);
        if(given.length!==expected.length||!timingSafeEqual(given,expected))throw invalid();
        const decoded=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));
        if(decoded.v!==1||decoded.filter!==fingerprint||!Array.isArray(decoded.after)||decoded.after.length!==4)throw invalid();
        const [nullDue,due,priority,id]=decoded.after;
        if(![0,1].includes(nullDue)||typeof due!=='string'||!Number.isInteger(priority)||priority<0||priority>3||!Number.isSafeInteger(id)||id<1)throw invalid();
        after=[nullDue,due,priority,id];
      }catch{throw invalid();}
    }
    const where=['1=1'],bindings:(string|number)[]=[];
    if(project){where.push('t.project_id=?');bindings.push(project.id);}
    if(states.length){where.push(`t.status IN (${states.map(()=>'?').join(',')})`);bindings.push(...states);}
    for(const tag of tags){where.push("EXISTS (SELECT 1 FROM taggings g JOIN tags n ON n.id=g.tag_id WHERE g.entity_type='ticket' AND g.entity_id=t.id AND n.name=?)");bindings.push(tag);}
    // SAVEPOINT supplies one read snapshot for rows/count without BEGIN IMMEDIATE's write lock.
    h.db.raw.exec('SAVEPOINT t130_ticket_page');
    try{
      const total=h.db.get<{n:number}>('SELECT COUNT(*) n FROM tickets t WHERE '+where.join(' AND '),...bindings)!.n;
      const pageWhere=[...where],pageBindings=[...bindings];
      if(after){pageWhere.push(`(t.due_at IS NULL,COALESCE(t.due_at,''),${rank},t.id) > (?,?,?,?)`);pageBindings.push(...after);}
      const found=h.db.all<Ticket>(`SELECT t.* FROM tickets t WHERE ${pageWhere.join(' AND ')} ORDER BY t.due_at IS NULL,t.due_at,${rank},t.id LIMIT ?`,...pageBindings,limit+1);
      const tickets=found.slice(0,limit),more=found.length>limit;let next_cursor:string|null=null;
      if(more){const body=Buffer.from(JSON.stringify({v:1,filter:fingerprint,after:keyOf(tickets.at(-1)!)})).toString('base64url');next_cursor=body+'.'+sign(body).toString('base64url');}
      const result={tickets:tickets.map(summarize),total,limit,next_cursor,as_of:new Date().toISOString(),consistency:'live' as const,
        order:'due date, priority, ticket id',scope:{project:project?'P:'+project.slug:null},states,tags};
      h.db.raw.exec('RELEASE t130_ticket_page');return result;
    }catch(error){h.db.raw.exec('ROLLBACK TO t130_ticket_page; RELEASE t130_ticket_page');throw error;}
  };
}

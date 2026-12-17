// Synthetic data only. Never starts an agent host or reads the live home.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {createServer} from 'node:net';
process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), 'harness-t29-'));
const { Harness } = await import('../../src/harness.ts');
export const h = new Harness();
h.definePosition({slug:'principal', title:'Principal', can_manage:true});
h.hire({handle:'tester', name:'Test Principal', kind:'human', position:'principal'});
h.hire({handle:'worker', name:'Activity fixture worker', kind:'agent'});
h.hire({handle:'other', name:'Another worker', kind:'agent'});
h.hire({handle:'silent', name:'Worker without activity', kind:'agent'});
export const me = h.staff('tester').id, worker = h.staff('worker').id, other = h.staff('other').id;
export const ticket = h.createTicket({by:me, title:'Review activity stream and progress updates', label:'activity feed', assignee:'worker'});
h.updateTicket(ticket, worker, {status:'in_progress', now:'Checking pagination and keeping the chat composer available.'});
export const session = h.queuePrompt(worker, 'Fixture only; do not run', {ticket_id:ticket});
export const conv = h.openConversation({by:me, members:['worker'], message:'Can you check the worker activity stream?'});
h.post(conv, worker, 'The feed shows progress above this chat. I am checking older records now.');
const article = h.kbWrite({by:worker, title:'Activity fixture conventions', body:'Synthetic browser fixture.', tags:['testing']});
for (let i = 0; i < 73; i++) h.emit({type:'worker.progress', entity:['ticket',ticket], actor:worker,
  summary:`@worker (T-${ticket}): ${i % 3 === 0 ? 'Verified activity paging' : i % 3 === 1 ? 'Checking narrow layout' : 'Preparing review evidence'} — step ${i + 1}; C-${conv}; ${article.slug}`,
  payload:{text:'PAYLOAD_SECRET_SENTINEL',ticket,session}});
h.emit({type:'worker.progress', entity:['staff',other], actor:other, summary:'OTHER_ACTOR_SENTINEL'});
h.emit({type:'session.input', entity:['session',session], actor:worker, summary:'SESSION_SECRET_SENTINEL', payload:{text:'SESSION_PAYLOAD_SECRET_SENTINEL'}});
h.emit({type:'message.posted', entity:['conversation',conv], actor:worker, summary:'CONVERSATION_SECRET_SENTINEL'});
h.emit({type:'unknown.private', entity:['staff',worker], actor:worker, summary:'UNKNOWN_SECRET_SENTINEL'});
h.emit({type:'worker.progress', entity:['ticket',999999], actor:worker, summary:'MISSING_ENTITY_SECRET_SENTINEL'});
h.emit({type:'worker.progress', entity:['staff',worker], actor:worker, summary:'@worker: <img src=x onerror=alert(1)> literal text T-999999 C-999999 kb:missing-article'});

export async function startFixture() {
  const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=(probe.address() as {port:number}).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  let ready!:()=>void;const listening=new Promise<void>(resolve=>ready=resolve);
  const web = startWeb(h, {me:'tester',port,onListening:()=>ready()});await listening;
  return {...web,home:process.env.HARNESS_HOME,async close(){await web.close();h.db.raw.close();},
    addProgress(text:string){return h.statusUpdate({by:worker,session_id:session,text});}};
}

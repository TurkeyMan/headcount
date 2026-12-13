import assert from 'node:assert/strict';
import { h, worker, ticket, session, startFixture } from './fixture.ts';
const {callTool}=await import('../../src/tools.ts');
const server = await startFixture();
const get = async (path = '') => {
  const r = await fetch(server.url + '/api/staff/worker/activity' + path);
  assert.equal(r.status,200); return r.json();
};
try {
  const first = await get();
  assert.equal(first.member,'worker'); assert.equal(first.events.length,50);
  assert.equal(first.current.ref,`T-${ticket}`); assert.match(first.current.now,/pagination/);
  assert.ok(first.events.every((e: any, i: number, a: any[]) => i === 0 || e.id < a[i-1].id));
  const serialized = JSON.stringify(first);
  for (const sentinel of ['PAYLOAD_SECRET','SESSION_SECRET','CONVERSATION_SECRET','UNKNOWN_SECRET','OTHER_ACTOR','MISSING_ENTITY_SECRET']) assert.ok(!serialized.includes(sentinel),sentinel);
  assert.match(serialized, /literal text/);
  assert.deepEqual(first.events[0].refs,[]); // missing entities remain plain text, never links
  const posted = first.events.find((e: any) => e.type === 'message.posted');
  assert.equal(posted.summary,'Posted message'); assert.ok(posted.refs.includes('C-1'));
  assert.ok(first.events.some((e: any) => e.refs.some((r: string) => r.startsWith('kb:'))));
  assert.equal(h.db.get<{n:number}>('SELECT COUNT(*) n FROM subscriptions')!.n,0);
  // Progress remains readable by a human who has no subscription or wake-up.
  assert.ok(first.events.some((e: any) => e.type === 'worker.progress' && e.summary.includes('step 73')));
  const older = await get('?before=' + first.older);
  assert.ok(older.events.length > 0 && older.events.length <= 50);
  assert.ok(older.events.every((e: any) => e.id < first.older));
  assert.equal(new Set([...first.events,...older.events].map(e=>e.id)).size, first.events.length + older.events.length);
  assert.equal(older.older,null);
  const ticketBefore=JSON.stringify(h.ticket(ticket));
  const logBefore=h.db.get<{n:number}>('SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?',ticket)!.n;
  const progress=JSON.parse(callTool({h,staffId:worker,sessionId:session},'status_update',{text:'Landed T116 tool through Activity endpoint'}));
  assert.equal(progress.recorded,true);
  const toolEvent=(await get()).events.find((e:any)=>e.id===progress.event);
  assert.equal(toolEvent.type,'worker.progress');
  assert.equal(toolEvent.summary,`@worker (T-${ticket}): Landed T116 tool through Activity endpoint`);
  assert.ok(toolEvent.refs.includes(`T-${ticket}`)); assert.equal('payload' in toolEvent,false);
  assert.equal(JSON.stringify(h.ticket(ticket)),ticketBefore);
  assert.equal(h.db.get<{n:number}>('SELECT COUNT(*) n FROM ticket_log WHERE ticket_id=?',ticket)!.n,logBefore);
  const repeat=JSON.parse(callTool({h,staffId:worker,sessionId:session},'status_update',{text:'Landed T116 tool through Activity endpoint'}));
  assert.equal(repeat.recorded,false);assert.equal(repeat.event,progress.event);
  const stableIds = older.events.map((e: any) => e.id);
  h.emit({type:'worker.progress',entity:['ticket',ticket],actor:worker,summary:'Fresh progress while reading history'});
  assert.deepEqual((await get('?before=' + first.older)).events.map((e: any)=>e.id),stableIds);
  h.updateTicket(ticket,worker,{now:'Current step changed without altering history.'});
  assert.match((await get('?before=' + first.older)).current.now,/changed/);
  h.updateTicket(ticket,h.staff('tester').id,{assignee:'other'});
  assert.equal((await get()).current,null); // stale session ticket is not current work
  h.db.run('UPDATE sessions SET ticket_id=NULL WHERE id=?',session);
  assert.equal((await get()).current,null);
  for (const cursor of ['0','-1','abc','1.2','9007199254740992']) {
    const r = await fetch(server.url + '/api/staff/worker/activity?before=' + cursor); assert.equal(r.status,400);
  }
  const asset = await fetch(server.url + '/assets/member-activity.js'); assert.match(asset.headers.get('content-type')!,/javascript/);
  console.log('PASS activity API: actor isolation, 50/cursor, concurrent insert, pin refresh/reassignment, safe summaries/refs, human without subscriptions, assets and invalid cursors');
} finally { await server.close(); }

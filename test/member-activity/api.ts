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
  assert.ok(first.events.every((e:any)=>e.type!=='message.posted'));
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
  assert.equal(toolEvent.summary,'Landed T116 tool through Activity endpoint');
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
  const concise=(await get()).events.find((e:any)=>e.type==='ticket.progress'&&e.summary.includes('Current step changed'));
  assert.equal(concise.summary,'now: Current step changed without altering history.');
  assert.deepEqual(concise.refs,[`T-${ticket}`]);
  // The latest preview uses the same concise projection, preserving the linked short ref.
  const previews=await(await fetch(server.url+'/api/staff/worker/progress')).json();
  assert.equal(previews[0].summary,concise.summary);assert.deepEqual(previews[0].refs,concise.refs);
  const sessionView=await(await fetch(server.url+`/api/session/S-${session}`)).json();
  assert.equal(sessionView.progress.summary,'Landed T116 tool through Activity endpoint');
  h.noteTicket(ticket,worker,'Checked the normal entry');
  const noted=(await get()).events.find((e:any)=>e.summary==='Checked the normal entry');assert.ok(noted);
  h.updateTicket(ticket,h.staff('tester').id,{title:'Renamed ticket with "quoted" words'});
  assert.equal((await get()).events.find((e:any)=>e.id===noted.id).summary,'Checked the normal entry');
  const revised=h.emit({type:'ticket.revised',entity:['ticket',ticket],actor:worker,summary:`T-${ticket} "Original \"quoted\" title" — @worker revised the ticket: ✓ check #17: proof retained`});
  assert.equal((await get()).events.find((e:any)=>e.id===revised).summary,'✓ check #17: proof retained');
  // Historical note identity, not latest/fresh note, supplies public rest fields.
  h.restNote({by:worker,session_id:session,category:'waiting',on:'@other',reason:'Original wait <script> stays literal',ticket_id:ticket});
  const rest1=h.db.get<{id:number;payload:string}>("SELECT id,payload FROM events WHERE type='rest.noted' AND actor_id=? ORDER BY id DESC LIMIT 1",worker)!;
  h.restNote({by:worker,session_id:session,category:'other',reason:'Newer reason must not replace history',ticket_id:ticket});
  const rests=(await get()).events;
  const historical=rests.find((e:any)=>e.id===rest1.id);
  assert.equal(historical.summary,'Stopped: waiting on @other — Original wait <script> stays literal');
  assert.deepEqual(historical.refs,['@other',`T-${ticket}`]);
  const missing=h.emit({type:'rest.noted',entity:['staff',worker],actor:worker,payload:{note:999999,category:'waiting-on-review',reason:'PAYLOAD_SECRET'},summary:'PRIVATE_REST_SUMMARY'});
  const legacy=(await get()).events.find((e:any)=>e.id===missing);
  assert.equal(legacy.summary,'Stopped: waiting — No reason recorded.');assert.deepEqual(legacy.refs,[]);
  const malformed=h.emit({type:'rest.noted',entity:['staff',worker],actor:worker,summary:'MALFORMED_REST_SECRET'});
  h.db.run('UPDATE events SET payload=? WHERE id=?','{',malformed);
  assert.equal((await get()).events.find((e:any)=>e.id===malformed).summary,'Stopped — No reason recorded.');
  const ownOther=h.db.insert('INSERT INTO rest_notes (staff_id,category,reason,on_ref,turns,created_at) VALUES (?,?,?,?,?,?)',h.staff('other').id,'other','OTHER_ACTOR_REST_SECRET',null,0,new Date().toISOString());
  const forged=h.emit({type:'rest.noted',entity:['staff',worker],actor:worker,payload:{note:ownOther,category:'done'},summary:'FORGED_REST_SECRET'});
  assert.equal((await get()).events.find((e:any)=>e.id===forged).summary,'Stopped: done — No reason recorded.');
  const noteId=JSON.parse(rest1.payload).note;
  h.db.run('UPDATE rest_notes SET on_ref=?,reason=? WHERE id=?','T-999999','x'.repeat(300),noteId);
  const bounded=(await get()).events.find((e:any)=>e.id===rest1.id);
  assert.equal(bounded.summary,'Stopped: waiting — '+'x'.repeat(160));assert.ok(!bounded.refs.includes('T-999999'));
  // Quiet rows must be omitted before LIMIT: a whole page of posts cannot hide updates.
  const visibleBefore=(await get()).events.map((e:any)=>e.id);
  for(let n=0;n<80;n++)h.emit({type:'message.posted',entity:['conversation',1],actor:worker,summary:'PRIVATE_QUIET_POST'});
  const afterQuiet=await get();assert.deepEqual(afterQuiet.events.map((e:any)=>e.id),visibleBefore);assert.equal(afterQuiet.events.length,50);
  assert.ok(!JSON.stringify(afterQuiet).includes('PRIVATE_QUIET_POST'));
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

// Finite disposable ordinary-entry HTTP contract checks. Manual serving lives under fixtures/.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {isOwnedFixtureHome} from './fixtures/owned-temp.ts';
import {createServer} from 'node:net';
const home=mkdtempSync(join(tmpdir(),'t130-filters-'));process.env.HARNESS_HOME=home;
console.log(JSON.stringify({stage:'setup',home,synthetic:true,pid:process.pid}));
const {Harness}=await import('../src/harness.ts');const {startWeb}=await import('./fixtures/web-authenticated.ts');
const h=new Harness();h.hire({handle:'fixture',kind:'human'});const by=h.staff('fixture').id;
const fixture=[['open',['alpha','beta']],['blocked',['alpha']],['done',['beta']],['cancelled',['alpha','beta']],['backlog',['gamma']],['review',[]],['in_progress',['alpha','delta']]] as const;
for(const [status,tags] of fixture){const id=h.createTicket({by,title:status+' ticket',tags:[...tags]});h.db.run('UPDATE tickets SET status=? WHERE id=?',status,id);}
const port=process.env.HARNESS_TICKET_FILTER_PORT?Number(process.env.HARNESS_TICKET_FILTER_PORT):await new Promise<number>((ok,bad)=>{const probe=createServer();probe.once('error',bad);probe.listen(0,'127.0.0.1',()=>{const address=probe.address();assert.ok(address&&typeof address!=='string');const p=address.port;probe.close(()=>ok(p));});});
const web=startWeb(h,{me:'fixture',port});
const get=async(path:string)=>{const result=await fetch(web.url+path);assert.equal(result.status,200);return result.json() as Promise<any>;};
try{
 const old=await get('/api/tickets');assert.ok(Array.isArray(old));assert.equal(old.length,5);assert.ok(old.every((t:any)=>Array.isArray(t.tags)));
 let page=await get('/api/tickets?filters=1');assert.equal(page.total,7);assert.equal(page.tickets.length,7);assert.equal(page.limit,200);assert.equal(page.next_cursor,null);assert.equal(new Set(page.tickets.map((t:any)=>t.status)).size,7);assert.deepEqual(page.tickets.find((t:any)=>t.ref==='T-1').tags,['alpha','beta']);
 assert.deepEqual((await get('/api/ticket/T-1')).tags,['alpha','beta']);
 for(const [asset,type] of [['ticket-filters.js','javascript'],['ticket-filters.css','css']]){const result=await fetch(web.url+'/assets/'+asset);assert.equal(result.status,200);assert.ok(result.headers.get('content-type')?.includes(type));await result.text();}
 const unknown=await fetch(web.url+'/assets/not-ticket-filters.js');assert.equal(unknown.status,404);await unknown.text();
 const html=await(await fetch(web.url+'/#/tickets/T-1')).text();assert.ok(html.includes("ticketFilterParams(filters.snapshot(),cursor)"));assert.ok(!html.includes("all ? 'Hide closed' : 'Show closed'"));
 for(let i=0;i<205;i++)h.createTicket({by,title:'cap fixture '+i});
 const older=h.createTicket({by,title:'Older matching closed ticket',priority:'low',tags:['old-match','alpha','beta']});h.db.run("UPDATE tickets SET status='done' WHERE id=?",older);
 page=await get('/api/tickets?filters=1');assert.equal(page.total,213);assert.equal(page.tickets.length,200);assert.ok(page.next_cursor);assert.ok(!page.tickets.some((t:any)=>t.ref==='T-'+older));
 const olderResult=await get('/api/tickets?filters=1&state=done&tag=old-match');assert.equal(olderResult.total,1);assert.equal(olderResult.tickets[0].ref,'T-'+older,'filters must apply before cap');
 assert.equal((await get('/api/tickets?filters=1&all=0&state=done&tag=old-match')).tickets[0].ref,'T-'+older,'old closed flag must not mask opt-in states');
 const both=await get('/api/tickets?filters=1&state=done&state=cancelled&tag=alpha&tag=beta');assert.deepEqual(both.tickets.map((t:any)=>t.ref),['T-4','T-'+older]);
 h.defineProject({by,slug:'in-scope',name:'In scope'});h.defineProject({by,slug:'other-scope',name:'Other scope'});
 const tied=[];for(let i=0;i<5;i++)tied.push(h.createTicket({by,title:'tied '+i,project:'in-scope',priority:'high',due_at:'2030-01-01',tags:['tied','scope-tag']}));
 const outside=h.createTicket({by,title:'must not leak to scoped rows/counts',project:'other-scope',priority:'high',due_at:'2030-01-01',tags:['tied','outside-only']});
 const scoped='/api/tickets?filters=1&project=in-scope&tag=tied&limit=2';let chunk=await get(scoped);const firstCursor=chunk.next_cursor;
 const seen=chunk.tickets.map((t:any)=>t.ref);assert.equal(chunk.total,5);assert.equal(chunk.scope.project,'P:in-scope');assert.ok(firstCursor);
 while(chunk.next_cursor){chunk=await get(scoped+'&cursor='+encodeURIComponent(chunk.next_cursor));seen.push(...chunk.tickets.map((t:any)=>t.ref));assert.equal(chunk.total,5);}
 assert.deepEqual(seen,tied.map(id=>'T-'+id));assert.equal(new Set(seen).size,5);assert.ok(!seen.includes('T-'+outside));assert.equal((await get('/api/tickets?filters=1&project=in-scope&tag=outside-only')).total,0);
 for(const query of [scoped.replace('tag=tied','tag=other')+'&cursor='+firstCursor,scoped.replace('in-scope','other-scope')+'&cursor='+firstCursor,scoped+'&state=done&cursor='+firstCursor,scoped+'&cursor=invalid','/api/tickets?filters=1&state=unknown','/api/tickets?filters=1&limit=201']){
  const result=await fetch(web.url+query);assert.equal(result.status,400);await result.text();
 }
 const [cursorBody,cursorSignature]=firstCursor.split('.');
 const tampered=cursorBody+'.'+(cursorSignature[0]==='A'?'B':'A')+cursorSignature.slice(1);
 const invalidSignature=await fetch(web.url+scoped+'&cursor='+tampered);assert.equal(invalidSignature.status,400);await invalidSignature.text();
 const otherPort=await new Promise<number>((ok,bad)=>{const probe=createServer();probe.once('error',bad);probe.listen(0,'127.0.0.1',()=>{const address=probe.address();assert.ok(address&&typeof address!=='string');probe.close(()=>ok(address.port));});});
 const otherServer=startWeb(h,{me:'fixture',port:otherPort});try{const result=await fetch(otherServer.url+scoped+'&cursor='+firstCursor);assert.equal(result.status,400);await result.text();}finally{await otherServer.close();}
 const changes=h.db.get<{n:number}>('SELECT total_changes() n')!.n;await get(scoped);assert.equal(h.db.get<{n:number}>('SELECT total_changes() n')!.n,changes,'page reads must not write');
 // Counts are live per request; a keyset cursor is not a historical snapshot.
 let live=await get(scoped);h.db.run("UPDATE tickets SET status='cancelled' WHERE id=?",tied[4]);
 live=await get(scoped+'&state=open');const oldTotal=live.total;assert.equal(oldTotal,4);
 h.db.run("UPDATE tickets SET status='cancelled' WHERE id=?",tied[3]);
 const afterMutation=await get(scoped+'&state=open&cursor='+encodeURIComponent(live.next_cursor));assert.equal(afterMutation.total,3);assert.equal(afterMutation.consistency,'live');assert.ok(afterMutation.as_of);
 // Moving a remaining row before the cursor can omit it from continuation; refresh finds it.
 h.db.run("UPDATE tickets SET priority='urgent' WHERE id=?",tied[2]);
 const moved=await get(scoped+'&state=open');assert.equal(moved.tickets[0].ref,'T-'+tied[2]);
 console.log('PASS HTTP/ordinary: seven states, old arrays, before-cap older closed match, OR/AND, scoped keyset ties/cursors, live mutation counts/no writes and exact assets.');
}finally{
 await web.close();h.db.raw.close();const target=resolve(home);assert.ok(isOwnedFixtureHome(target,tmpdir(),'t130-filters-'));rmSync(target,{recursive:true,force:true});
 console.log(JSON.stringify({stage:'closed',home,synthetic:true,pid:process.pid}));
}

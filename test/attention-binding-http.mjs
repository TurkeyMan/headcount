// Actual actor-bound HTTP with disposable data; createView is domain-only, no browser DOM.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join,dirname,basename} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {createAttention,createSingleHomeAttentionAdapter,countLabel} from '../src/web/attention.js';
import {createAttentionBinding} from '../src/web/attention-binding.js';
const tempRoot=resolve(tmpdir()),home=mkdtempSync(join(tempRoot,'attention-caller-http-'));process.env.HARNESS_HOME=home;
const {Harness}=await import('../src/harness.ts');const {startWeb}=await import('./fixtures/web-authenticated.ts');
const h=new Harness();let server,binding,posts=0;const counts=[],outcomes=[],timers=new Map();
const origin={id:'owned-company',name:'Owned HTTP Company',activationEpoch:1};
try {
 h.hire({handle:'actor',kind:'human'});h.hire({handle:'other',kind:'human'});h.hire({handle:'worker',kind:'agent'});
 const by=h.staff('worker').id,actor=h.staff('actor').id,other=h.staff('other').id;
 h.askDecision({by,to:'actor',working_on:'Owned HTTP test',why_yours:'Fixture choice',situation:'Disposable only',question:'Use fixture?',options:['Yes','No']});
 h.askAssistance({by,to:'actor',working_on:'Owned HTTP test',summary:'Inspect fixture',instructions:'Disposable only'});
 for(let i=0;i<65;i++)h.emit({type:'message.mentioned',entity:['staff',by],actor:by,notify:[actor],summary:'Owned unread '+i});
 h.emit({type:'message.mentioned',entity:['staff',by],actor:by,notify:[other],summary:'Other actor unread'});
 const unread=id=>h.db.get('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND read_at IS NULL',id).n;
 const beforeOther=unread(other);assert.ok(unread(actor)>60);
 const reservation=createServer();reservation.listen(0,'127.0.0.1');await once(reservation,'listening');const port=reservation.address().port;await new Promise(r=>reservation.close(r));
 server=startWeb(h,{me:'actor',port});
 const json=async(path,options={})=>{const response=await fetch(server.url+'/api/'+path,{...options,headers:{connection:'close',...options.headers}});assert.ok(response.ok);return response.json();};
 const adapter=createSingleHomeAttentionAdapter({context:origin,readState:signal=>json('state',{signal}),readInbox:signal=>json('inbox',{signal}),markAllRead:()=>{posts++;return json('inbox/read',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});}});
 binding=createAttentionBinding({host:{},context:origin,adapter,onCounts:c=>counts.push(c),onOutcome:o=>outcomes.push(o),isCurrent:()=>true,schedule:fn=>{timers.set(1,fn);return 1;},unschedule:id=>timers.delete(id),createView:opts=>createAttention(opts)});
 await binding.resumeCounts();assert.equal(counts.at(-1).requests,2);assert.equal(countLabel(counts.at(-1).unreadAlerts),'50+');assert.equal(posts,0);assert.equal(timers.size,1);
 await binding.resume();await Promise.all([binding.markAllRead(),binding.markAllRead()]);
 assert.equal(posts,1);assert.equal(unread(actor),0);assert.equal(unread(other),beforeOther);assert.equal(counts.at(-1).unreadAlerts,0);assert.equal(counts.at(-1).requests,2);assert.ok(binding.countsSnapshot().requests.every(r=>r.status==='open'));
 assert.equal(outcomes.length,1);assert.equal(outcomes[0].scope.recipient,'@actor');assert.equal(outcomes[0].context.id,origin.id);
 console.log('PASS actual caller+actor HTTP: off-view capped counts/no automatic POST, one explicit scope-validated read mutation clears >60, rail0/pending2, other actor unchanged; no browser DOM proof');
} finally {
 binding?.dispose();assert.equal(timers.size,0);
 if(server){const raw=server.close();raw.closeAllConnections();await once(raw,'close');}
 h.db.raw.close();if(dirname(resolve(home))!==tempRoot||!basename(home).startsWith('attention-caller-http-'))throw Error('Unexpected cleanup target');rmSync(home,{recursive:true,force:true});
 console.log('Closed exact owned server/database/count lifecycle and removed disposable home');
}

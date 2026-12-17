// Owned disposable fixture, injected status evidence only. No Host/provider or live GitHub observation.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { DB } from '../../src/db.ts';
import { CompanyContext } from '../../src/company.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from './web-authenticated.ts';
import { createPrStatusCache, type PrState } from '../../src/pr-status.ts';

export async function createPrFixture(companyId='fixture-pr-alpha',withObservation=true) {
  const home=mkdtempSync(join(tmpdir(),'t195-')),h=new Harness(new DB(new CompanyContext(home,companyId)));
  h.definePosition({slug:'principal',title:'Fixture principal',can_manage:true});
  h.hire({handle:'human',name:'Synthetic PR status fixture',kind:'human',position:'principal'});
  const by=h.staff('human').id,states=new Map<number,PrState>(),tickets=new Map<string,number>();
  const names=['draft','open','failed','merged','unknown','multiple','waiting'];
  for(const [index,name] of names.entries()) {
    h.hire({handle:name,name:'Fixture '+name,kind:'agent'});
    const ticket=h.createTicket({by,owner:'human',assignee:name,title:'Fixture '+name});tickets.set(name,ticket);
    const at=new Date().toISOString();
    const session=h.db.insert('INSERT INTO sessions(staff_id,status,ticket_id,runtime,model,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',h.staff(name).id,'idle',ticket,'codex','fixture-model',at,at);
    const number=101+index;
    h.saveCodeRef(ticket,by,{repo_url:'https://github.com/TurkeyMan/headcount',pr_url:`https://github.com/TurkeyMan/headcount/pull/${number}`});
    states.set(number,name==='multiple'||name==='waiting'?'open':name as PrState);
    if(name==='multiple')h.saveCodeRef(ticket,by,{repo_url:'https://github.com/TurkeyMan/headcount',pr_url:'https://github.com/TurkeyMan/headcount/pull/999'});
    if(name==='waiting')h.restNote({by:h.staff(name).id,session_id:session,category:'waiting',on:'@human',reason:'Fixture waiting popover'});
  }
  let clock=Date.now(),observations=0;
  const cache=createPrStatusCache({now:()=>clock,ttlMs:1000,backoffMs:1000,repositories:[{companyId,owner:'TurkeyMan',repository:'headcount',repositoryId:1494069525,
    workflowId:452088994,workflowPath:'.github/workflows/full-suite.yml',workflowBlob:'8d6d00ba328c5014e7c4ab34951e316b610d7c07',jobName:'Linux landing suite',appId:15368}],
    observe:async(_p,link)=>{
      observations++;const state=states.get(link.number)||'open';if(state==='unknown')throw Error('Synthetic unavailable; private details stay hidden');
      return {repositoryId:1494069525,number:link.number,identity:{head:'1'.repeat(40),base:'2'.repeat(40),preview:'3'.repeat(40)},state,ciVerified:state==='failed'};
    }});
  const reserve=createServer();await new Promise<void>(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=(reserve.address() as {port:number}).port;await new Promise<void>((resolve,reject)=>reserve.close(error=>error?reject(error):resolve()));
  let ready!:()=>void;const listening=new Promise<void>(resolve=>{ready=resolve;});
  const web=startWeb(h,{me:'human',port,onListening:ready,...(withObservation?{prStatuses:cache}:{})});await listening;
  return {url:web.url,h,home,tickets,observations:()=>observations,
    advance(ms=1001){clock+=ms;},set(name:string,state:PrState){states.set(101+names.indexOf(name),state);clock+=1001;},
    async dispose(){cache.dispose();await web.close();h.db.raw.close();rmSync(home,{recursive:true,force:true});}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(!process.argv.includes('--serve'))throw Error('Manual fixture requires --serve');
  const fixture=await createPrFixture();console.log('FIXTURE '+fixture.url+' (synthetic observations; no live authority)');
  const close=async()=>{await fixture.dispose();process.exit();};process.once('SIGINT',close);process.once('SIGTERM',close);
}

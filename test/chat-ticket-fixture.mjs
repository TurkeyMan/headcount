// Real web entry and tools, synthetic records only. No agent host or production home.
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
export async function createFixture() {
 const home=mkdtempSync(join(tmpdir(),'harness-t108-browser-'));
 process.env.HARNESS_HOME=home;
 let h;
 try {
 const {Harness}=await import('../src/harness.ts');
 const {startWeb}=await import('./fixtures/web-authenticated.ts');
 h=new Harness();
 h.definePosition({slug:'principal',title:'Principal',can_manage:true});
 h.definePosition({slug:'coder',title:'Coder',kind:'worker',reports_to:'principal'});
 h.hire({handle:'tester',kind:'human',position:'principal'});
 h.hire({handle:'alice',kind:'agent',position:'coder'});
 const by=h.staff('tester').id,alice=h.staff('alice').id;
 const ticket=h.createTicket({by,title:'Readable full ticket title',label:'ticket titles'});
 const literal=h.createTicket({by,title:'<img src=x onerror=alert(1)> literal title'});
 const fallback=h.createTicket({by,title:'Fallback title that stays readable on a very narrow chat viewport'});
 const body=`Existing T-${ticket}, repeated T-${ticket}; missing T-9999. Literal T-${literal}. Fallback T-${fallback}.`;
 const conv=h.openConversation({by,members:['alice'],title:'T108 disposable reference chat',message:body});
 const decision=h.askDecision({by:alice,to:'tester',working_on:'Browser fixture only',why_yours:'Fixture human',situation:'Synthetic records',question:'Continue fixture?',options:['Continue','Stop']});
 h.post(Number(decision.side_chat.replace('C-','')),alice,`Side reply T-${ticket} and T-9999`);
 const reserve=createServer();await new Promise((ok,bad)=>{reserve.once('error',bad);reserve.listen(0,'127.0.0.1',ok);});
 const port=reserve.address().port;await new Promise(ok=>reserve.close(ok));
 let ready;const listening=new Promise(ok=>ready=ok);
 const server=startWeb(h,{me:'tester',port,onListening:ready});await listening;
 return {base:`http://127.0.0.1:${port}`,home,ticket,literal,fallback,conv:`C-${conv}`,side:decision.side_chat,body,
  async close(){await server.close();h.db.raw.close();rmSync(home,{recursive:true,force:true});}};
 } catch(error) {h?.db.raw.close();rmSync(home,{recursive:true,force:true});throw error;}
}

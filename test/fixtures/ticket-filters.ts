// Fresh T130 current ordinary-entry fixture. Synthetic databases only; no Host/provider.
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {isOwnedFixtureHome} from './owned-temp.ts';
import {createHash} from 'node:crypto';
import {CompanyContext} from '../../src/company.ts';
import {DB} from '../../src/db.ts';
import {Harness} from '../../src/harness.ts';
import {registerCompany} from '../../src/company-registration.ts';
import {openWebCompanies} from '../../src/web-companies.ts';
import {startWeb} from './web-authenticated.ts';
if(!process.argv.includes('--serve')) { console.log('Manual synthetic fixture: pass --serve to start; stop via owned stdin.'); } else {
const root=mkdtempSync(join(tmpdir(),'t130-current-'));
const states=['open','blocked','done','cancelled','backlog','review','in_progress'];
function seed(id:string){
  const context=new CompanyContext(join(root,id),id),h=new Harness(new DB(context));
  h.definePosition({slug:'manager',title:'Manager',can_manage:true});
  h.hire({handle:'operator',name:'Synthetic operator',kind:'human',position:'manager'});
  h.hire({handle:'worker',name:'Synthetic worker',kind:'agent'});
  registerCompany(h.db,{name:id,owner:'operator'});const by=h.staff('operator').id;
  const tags=[['alpha','beta'],['alpha'],['beta'],['alpha','beta'],['gamma'],[],['alpha','delta']];
  states.forEach((status,i)=>{const ticket=h.createTicket({by,title:`${id} ${status} fixture`,assignee:'worker',brief:'Synthetic detail retained while filtering and polling.',tags:tags[i]});h.db.run('UPDATE tickets SET status=? WHERE id=?',status,ticket);});
  h.updateTicket(1,by,{now:'Synthetic current step'});
  for(let i=0;i<205;i++)h.createTicket({by,title:`${id} additional record ${i+1}`});
  const older=h.createTicket({by,title:`${id} older matching closed ticket`,priority:'low',tags:['old-match','alpha','beta']});
  h.db.run("UPDATE tickets SET status='done' WHERE id=?",older);
  return {h,context,older};
}
const alpha=seed('t130-alpha'),beta=seed('t130-beta');beta.h.db.raw.close();
const companies=openWebCompanies(alpha.h,'operator',{version:2,revision:'synthetic-t130-current',companies:[
  {id:'t130-alpha',home:alpha.context.home,operator:'operator'}, {id:'t130-beta',home:beta.context.home,operator:'operator'}]});
let web!:ReturnType<typeof startWeb>;
await new Promise<void>(onListening=>{web=startWeb(alpha.h,{me:'operator',port:0,companies,onListening});});
const files=['src/web.ts','src/web/index.html','src/web/ticket-filters.js','src/web/ticket-filters.css','src/ticket-page.ts','test/fixtures/ticket-filters.ts','test/fixtures/owned-temp.ts'];
console.log(JSON.stringify({stage:'ready',synthetic:true,pid:process.pid,home:root,
  urls:{alpha:web.url+'/c/t130-alpha/#/tickets/T-1',beta:web.url+'/c/t130-beta/#/tickets/T-1'},older:alpha.older,
  hashes:Object.fromEntries(files.map(file=>[file,createHash('sha256').update(readFileSync(new URL('../../'+file,import.meta.url))).digest('hex')]))}));
await new Promise<void>(done=>{process.stdin.setEncoding('utf8');process.stdin.on('data',async text=>{if(String(text).trim()==='stop'){await web.close();alpha.h.db.raw.close();process.stdin.pause();done();}});});
const target=resolve(root);if(!isOwnedFixtureHome(target,tmpdir(),'t130-current-'))throw Error('Unexpected synthetic cleanup boundary');
rmSync(target,{recursive:true,force:true});console.log(JSON.stringify({stage:'closed',synthetic:true,pid:process.pid,home:root}));
}

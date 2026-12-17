// Actual normal app, two explicitly registered disposable homes. No runtime.
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {CompanyContext} from '../../src/company.ts';
import {DB} from '../../src/db.ts';
import {Harness} from '../../src/harness.ts';
import {registerCompany} from '../../src/company-registration.ts';
import {openWebCompanies} from '../../src/web-companies.ts';
import {startWeb} from './web-authenticated.ts';
const root=process.env.HARNESS_HOME;
if(!root||!process.env.COMPANY_GUIDANCE_FIXTURE)throw Error('Disposable fixture environment required');
const homes=['alpha','beta'].map(id=>{
  const h=new Harness(new DB(new CompanyContext(join(root,id),id)));
  h.hire({handle:'tester',name:'Fixture human',kind:'human'});
  registerCompany(h.db,{name:id==='alpha'?'Alpha registered':'Beta registered',owner:'tester'});
  return h;
});
homes[1].setStartupGuidance(homes[1].staff('tester').id,{company:{name:'Beta guidance label',text:'Existing beta guidance'}});
const companies=openWebCompanies(homes[0],'tester',{version:2,revision:'fixture',companies:homes.map(h=>({id:h.context.id,home:h.context.home,operator:'tester'}))});
const web=await new Promise<ReturnType<typeof startWeb>>(ok=>{const w=startWeb(homes[0],{me:'tester',port:0,companies,onListening:()=>ok(w)});});
console.log(JSON.stringify({ready:true,url:web.url}));
let closing=false;
async function close(){if(closing)return;closing=true;await web.close();for(const h of homes)if(h.db.raw.isOpen)h.db.raw.close();console.log(JSON.stringify({closed:true}));process.exit(0);}
createInterface({input:process.stdin}).on('line',()=>{void close();});process.on('SIGTERM',()=>{void close();});

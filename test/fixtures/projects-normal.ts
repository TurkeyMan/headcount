import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {pathToFileURL} from 'node:url';
import type { ForgeService } from '../../src/forge-service.ts';
import {isOwnedFixtureHome} from './owned-temp.ts';

export async function createProjectsNormalFixture(forgeService?: ForgeService){
 const home=mkdtempSync(join(tmpdir(),'t252-'));process.env.HARNESS_HOME=home;process.env.HARNESS_FIXTURE_HOME_ONLY='1';
 const {Harness}=await import('../../src/harness.ts');const {DB}=await import('../../src/db.ts');const {CompanyContext}=await import('../../src/company.ts');
 const {registerCompany}=await import('../../src/company-registration.ts');const {openWebCompanies}=await import('../../src/web-companies.ts');const {startWeb}=await import('./web-authenticated.ts');
 function company(id:string){const h=new Harness(new DB(new CompanyContext(join(home,id),id)));
  h.definePosition({slug:'manager',title:'Manager',can_manage:true});h.hire({handle:'operator',name:'Synthetic operator',kind:'human',position:'manager'});
  registerCompany(h.db,{name:id==='t252-alpha'?'Alpha company':'Beta company',owner:'operator'});return h;
 }
 const alpha=company('t252-alpha'),beta=company('t252-beta');
 alpha.defineProject({slug:'same',name:'Alpha same',by:alpha.staff('operator').id});
 alpha.defineProject({slug:'new',name:'Actual new slug',by:alpha.staff('operator').id});beta.db.raw.close();
 const companies=openWebCompanies(alpha,'operator',{version:2,revision:'synthetic-t252',companies:[
  {id:'t252-alpha',home:alpha.context.home,operator:'operator'},{id:'t252-beta',home:join(home,'t252-beta'),operator:'operator'}]});
 const reserve=createServer();let port=0;
 for(let attempt=0;attempt<20;attempt++){
  const candidate=30000+Math.floor(Math.random()*20000);
  try{await new Promise<void>((done,bad)=>{reserve.once('error',bad);reserve.listen(candidate,'127.0.0.1',()=>{reserve.removeListener('error',bad);done();});});port=candidate;break;}catch(error:any){if(error.code!=='EADDRINUSE')throw error;}
 }
 if(!port)throw Error('No owned loopback fixture port available');await new Promise<void>(done=>reserve.close(()=>done()));
 let web!:ReturnType<typeof startWeb>;await new Promise<void>(onListening=>{web=startWeb(alpha,{me:'operator',port,companies,forgeService,onListening});});
 return {home,alpha,companies,web,url:web.url,urls:{alpha:web.url+'/c/t252-alpha/#/projects',beta:web.url+'/c/t252-beta/#/projects'},
  async dispose(){await web.close();alpha.db.raw.close();if(!isOwnedFixtureHome(home,tmpdir(),'t252-'))throw Error('Owned fixture cleanup guard');rmSync(home,{recursive:true,force:true});if(existsSync(home))throw Error('Fixture home remains');}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href&&process.argv.includes('--serve')){
 const fixture=await createProjectsNormalFixture();console.log(JSON.stringify({stage:'ready',synthetic:true,pid:process.pid,home:fixture.home,url:fixture.url,urls:fixture.urls}));
 await new Promise<void>(done=>{process.stdin.setEncoding('utf8');process.stdin.on('data',data=>{if(String(data).includes('stop'))done();});process.stdin.once('end',done);});
 process.stdin.pause();await fixture.dispose();console.log(JSON.stringify({stage:'closed',pid:process.pid,home:fixture.home}));
}

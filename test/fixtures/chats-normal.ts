import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isOwnedFixtureHome} from './owned-temp.ts';

export async function createChatsNormalFixture(){
 const home=mkdtempSync(join(tmpdir(),'t270-'));process.env.HARNESS_HOME=home;process.env.HARNESS_FIXTURE_HOME_ONLY='1';
 const {Harness}=await import('../../src/harness.ts');const {DB}=await import('../../src/db.ts');const {CompanyContext}=await import('../../src/company.ts');
 const {registerCompany}=await import('../../src/company-registration.ts');const {openWebCompanies}=await import('../../src/web-companies.ts');const {startWeb}=await import('./web-authenticated.ts');
 function seed(id:string,label:string,operator:string,registered=true){
  const h=new Harness(new DB(new CompanyContext(join(home,id),id)));
  h.definePosition({slug:'manager',title:'Manager',can_manage:true});
  for(const handle of ['alex','bea','peer'])h.hire({handle,name:label+' '+handle,kind:'human',position:'manager'});
  if(registered)registerCompany(h.db,{name:label,owner:operator});
  const alex=h.staff('alex').id,bea=h.staff('bea').id;
  const first=h.openConversation({by:alex,members:['peer'],title:label+' Alex chat',message:'First '+label});
  const second=h.openConversation({by:bea,members:['peer'],title:label+' Bea chat',message:'Second '+label});
  h.openConversation({by:operator==='alex'?bea:alex,members:['peer'],title:label+' untagged hiddenneedle',message:'Discover only'});
  const mine=operator==='alex'?first:second;
  h.concludeConversation(mine,h.staff(operator).id,'Synthetic concluded');
  for(let n=0;n<43;n++){
   const conversation=h.openConversation({by:h.staff(operator).id,members:['peer'],title:label+' older '+n});
   h.db.run('UPDATE conversations SET updated_at=? WHERE id=?','2020-01-01T00:00:00.000Z',conversation);
  }
  return h;
 }
 const alpha=seed('t270-alpha','Alpha','alex'),beta=seed('t270-beta','Beta','bea'),legacy=seed('t270-legacy','Legacy','alex',false);
 beta.db.raw.close();
 const companies=openWebCompanies(alpha,'alex',{version:2,revision:'synthetic-t270',companies:[
  {id:'t270-alpha',home:alpha.context.home,operator:'alex'},{id:'t270-beta',home:join(home,'t270-beta'),operator:'bea'}]});
 let web!:ReturnType<typeof startWeb>,legacyWeb!:ReturnType<typeof startWeb>;
 await new Promise<void>(onListening=>{web=startWeb(alpha,{me:'alex',port:0,companies,onListening});});
 await new Promise<void>(onListening=>{legacyWeb=startWeb(legacy,{me:'alex',port:0,onListening});});
 return {home,alpha,companies,web,legacyWeb,url:web.url,legacyUrl:legacyWeb.url,
  async dispose(){await Promise.all([web.close(),legacyWeb.close()]);alpha.db.raw.close();legacy.db.raw.close();
   if(!isOwnedFixtureHome(home,tmpdir(),'t270-'))throw Error('Owned fixture cleanup guard');rmSync(home,{recursive:true,force:true});if(existsSync(home))throw Error('Owned fixture home remains');}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href&&process.argv.includes('--serve')){
 globalThis.fetch=async()=>{throw Error('Outbound fetch forbidden in synthetic Chats fixture');};
 const fixture=await createChatsNormalFixture();
 console.log(JSON.stringify({stage:'ready',synthetic:true,pid:process.pid,home:fixture.home,url:fixture.url,legacyUrl:fixture.legacyUrl}));
 await new Promise<void>(done=>{let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',data=>{input+=data;if(input.includes('stop\n'))done();});process.stdin.once('end',done);});
 process.stdin.pause();await fixture.dispose();console.log(JSON.stringify({stage:'closed',pid:process.pid,home:fixture.home}));
}

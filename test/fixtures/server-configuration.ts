// Explicit disposable normal-entry fixture. No Host, worker dispatch or provider calls.
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {DB} from '../../src/db.ts';
import {CompanyContext} from '../../src/company.ts';
import {Harness} from '../../src/harness.ts';
import {startWeb} from './web-authenticated.ts';
export async function createConfigurationFixture(){
 const home=mkdtempSync(join(tmpdir(),'t200-')),h=new Harness(new DB(new CompanyContext(home,'t200-disposable')));
 h.definePosition({slug:'principal',title:'Principal',can_manage:true});
 h.hire({handle:'human',name:'Configuration fixture',kind:'human',position:'principal'});
 h.defineAccount({name:'alpha',provider:'claude',kind:'default',note:'Fixture alpha note'});
 h.defineAccount({name:'beta',provider:'codex',kind:'default',note:'Fixture beta note'});
 const reserve=createServer();await new Promise<void>(ok=>reserve.listen(0,'127.0.0.1',ok));
 const port=(reserve.address() as {port:number}).port;await new Promise<void>(ok=>reserve.close(()=>ok()));
 let ready!:()=>void;const listening=new Promise<void>(ok=>{ready=ok;});
 const web=startWeb(h,{me:'human',port,onListening:ready});await listening;
 return {url:web.url,async dispose(){await web.close();h.db.raw.close();rmSync(home,{recursive:true,force:true});}};
}

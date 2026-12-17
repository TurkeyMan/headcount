// Disposable normal-entry fixture plus a source-exact shell component surface. No Host/provider.
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer as reserveServer} from 'node:net';
import {createServer} from 'node:http';
import {DB} from '../../src/db.ts';
import {CompanyContext} from '../../src/company.ts';
import {Harness} from '../../src/harness.ts';
import {startWeb} from './web-authenticated.ts';
async function freePort(){const s=reserveServer();await new Promise<void>(resolve=>s.listen(0,'127.0.0.1',resolve));const port=(s.address() as {port:number}).port;await new Promise<void>(resolve=>s.close(()=>resolve()));return port;}
export async function createRolesFixture() {
 const home=mkdtempSync(join(tmpdir(),'t199-')),h=new Harness(new DB(new CompanyContext(home,'t199-disposable')));
 h.definePosition({slug:'principal',title:'Principal',can_manage:true});h.hire({handle:'human',name:'Role fixture',kind:'human',position:'principal'});
 h.definePosition({slug:'coder',title:'Coder',description:'Original role responsibility',reports_to:'principal'});
 h.hire({handle:'coder',name:'Fixture coder',kind:'agent',position:'coder'});
 const port=await freePort();let ready!:()=>void;const listening=new Promise<void>(resolve=>{ready=resolve;});
 const web=startWeb(h,{me:'human',port,onListening:ready});await listening;
 const files:Record<string,[URL,string]>={'/shell.js':[new URL('../../src/web/shell.js',import.meta.url),'text/javascript'],
  '/shell.css':[new URL('../../src/web/shell.css',import.meta.url),'text/css']};
 const component=createServer((req,res)=>{
  const path=new URL(req.url||'/', 'http://fixture').pathname,asset=files[path];
  if(asset){res.setHeader('content-type',asset[1]);res.end(readFileSync(asset[0]));return;}
  if(path!=='/'){res.statusCode=404;res.end();return;}
  res.setHeader('content-type','text/html');res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/shell.css"><style>:root{--panel:white;--ink:#222;--muted:#666}body{margin:0;font:14px system-ui}#main{padding:12px}</style><script type="module">import {createShell} from '/shell.js'; const shell=createShell({root:document.body}); const main=document.createElement('main');main.id='main';main.textContent='Main detail remains mounted';shell.viewHost.append(main);window.fixtureShell=shell;window.teamNode=document.createElement('div');teamNode.textContent='Populated People sidebar';shell.setSidebar('team',teamNode);shell.update({view:'team',title:'Messages'});</script>`);
 });
 await new Promise<void>(resolve=>component.listen(0,'127.0.0.1',resolve));
 return {url:web.url,componentUrl:`http://127.0.0.1:${(component.address() as {port:number}).port}`,
  async dispose(){await web.close();await new Promise<void>((resolve,reject)=>component.close(e=>e?reject(e):resolve()));h.db.raw.close();rmSync(home,{recursive:true,force:true});}};
}

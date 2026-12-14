// Prepared exact-entry frontend on the actual V524 opt-in HTTP fixture. Never launches a browser.
import {readFileSync} from 'node:fs';import {resolve,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
import {startRoleCreateBackend} from './t145-backend.mjs';
const here=dirname(fileURLToPath(import.meta.url));
export async function startT145Fixture(){
 const fixture=await startRoleCreateBackend();
 const files=new Set(['shell.js','shell.css','company-binding.js','company-message-transport.js','company-context.js','company-selector.js','management-application.js','management-recovery.js','role-access.js','role-create.js','projects.js','projects.css','tickets.js','markdown.js','tickets.css','attention.js','attention.css','attention-binding.js','personal-conversations.js','personal-conversations.css','message-panes.js','message-panes.css','message-state.js','message-renderer.js','message-workspace.js']);
 fixture.setFallback(async(req,res)=>{
  const url=new URL(req.url,fixture.url),json=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
  try{
   if(url.pathname==='/fixture/control'&&req.method==='POST'){
    let raw='';for await(const part of req){raw+=part;if(raw.length>2000)throw Error('Oversized fixture control');}const value=JSON.parse(raw||'{}');
    if(value.company){if(!fixture.companies.some(c=>c.id===value.company))return json({error:'Unknown fixture company'},400),true;fixture.grant(value.company,value.resource,value.target||'*',Boolean(value.enabled));}
    if(typeof value.active==='boolean')fixture.setActive(value.active);
    if(typeof value.holdWrites==='boolean'){fixture.holdWrites(value.holdWrites);if(!value.holdWrites)fixture.releaseWrites();}
    return json({ok:true}),true;
   }
   if(url.pathname==='/fixture/metrics')return json({commands:fixture.commands,dispatches:fixture.dispatches}),true;
   if(url.pathname==='/'){
    let html=readFileSync(resolve(here,'../src/web/index.html'),'utf8');
    const bootstrap=`document.title='T145 disposable management fixture';
const fixtureRequest=async({method,path,body,signal})=>{const response=await fetch(path,{method,signal,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const value=await response.json();if(!response.ok)throw Error(value.error||'Unavailable');return value;};
const fixtureOptions={createRoleHint:true,companies:${JSON.stringify(fixture.companies)},request:fixtureRequest,read:(company,path,signal)=>fixtureRequest({method:'GET',path:'/api/companies/'+company+'/management/'+path,signal}),readPaths:['state','positions','projects','accounts','role-editor/same-role','role-runtime/same-role','role-account-model/same-role?account=second'],onOutcome:()=>{},onError:error=>console.error('Fixture read unavailable',error.message)};
history.replaceState(null,'','#/create-role');window.t145={binding:configureCompanyManagement(fixtureOptions),rebind(){this.binding=configureCompanyManagement(fixtureOptions);return this.binding;}};window.t145.binding.context.select('openwatt');`;
    if(!html.includes('refresh().then(route);'))throw Error('Exact bootstrap marker absent');
    html=html.replace('refresh().then(route);',bootstrap);res.writeHead(200,{'content-type':'text/html'});res.end(html);return true;
   }
   const file=url.pathname.startsWith('/assets/')?url.pathname.slice(8):null;
   if(file&&files.has(file)){res.writeHead(200,{'content-type':file.endsWith('.css')?'text/css':'text/javascript'});res.end(readFileSync(resolve(here,'../src/web',file)));return true;}
   return false;
  }catch(error){json({error:error.message},400);return true;}
 });
 return fixture;
}
if(process.argv.includes('--serve')){
 const fixture=await startT145Fixture();console.log('Synthetic principal/grants; actual V524 HTTP; cap0; native NOT RUN: '+fixture.url);
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await fixture.close();process.exit();});
}

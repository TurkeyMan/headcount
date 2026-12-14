// Disposable exact-entry fixture. Fixed synthetic actor/grants, NOT production authentication.
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
const here=dirname(fileURLToPath(import.meta.url));
export async function startProjectsFixture(){
 const home=mkdtempSync(join(tmpdir(),'projects-browser-'));process.env.HARNESS_HOME=home;
 const {Harness}=await import('../src/harness.ts'),{DB}=await import('../src/db.ts'),{callTool}=await import('../src/tools.ts');
 const companies=[{id:'openwatt',name:'OpenWatt'},{id:'beautifulcode',name:'BeautifulCode'}],homes=new Map(),grants=new Map(companies.map(c=>[c.id,true]));
 const outcomes=[],commands=[],held=[];let delay=false,next=0;
 for(const company of companies){const path=join(home,company.id);mkdirSync(path);const h=new Harness(new DB(join(path,'harness.db')));h.hire({handle:'actor',kind:'human',name:'Synthetic actor'});h.defineProject({by:h.staff('actor').id,slug:'same',name:company.name+' project',description:'PRIVATE_DESCRIPTION_MARKER PRIVATE_TICKET_MARKER'});homes.set(company.id,h);}
 const assets=new Set(['shell.js','shell.css','company-binding.js','company-message-transport.js','company-context.js','company-selector.js','management-application.js','management-recovery.js','role-access.js','projects.js','projects.css','tickets.js','markdown.js','tickets.css','attention.js','attention.css','attention-binding.js','personal-conversations.js','personal-conversations.css','message-panes.js','message-panes.css','message-state.js','message-renderer.js','message-workspace.js']);
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1'),json=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
  const body=async()=>{let text='';for await(const part of req){text+=part;if(text.length>10000)throw Error('Fixture payload too large');}return JSON.parse(text||'{}');};
  try{
   if(url.pathname==='/fixture/metrics')return json({commands,outcomes});
   if(url.pathname==='/fixture/control'&&req.method==='POST'){
    const control=await body();if(control.company){if(!homes.has(control.company))return json({error:'Unknown fixture company'},400);grants.set(control.company,Boolean(control.grant));}
    if(typeof control.delay==='boolean'){delay=control.delay;if(!delay)for(const done of held.splice(0))done();}return json({ok:true});
   }
   const state=/^\/fixture\/state\/([^/]+)$/.exec(url.pathname);
   if(state){if(!homes.has(state[1])||!grants.get(state[1]))return json({error:'Access denied'},403);return json({company:state[1],value:{me:'actor',staff:[],org:[],retired:0,host:null,unread:null,decisions:null,accounts:null}});}
   const projects=/^\/api\/companies\/([^/]+)\/management\/projects$/.exec(url.pathname);
   if(projects){
    if(req.method!=='GET')return json({error:'Method not allowed'},405);if(url.search)return json({error:'Unsupported query'},400);
    const id=projects[1],h=homes.get(id);if(!h||!grants.get(id))return json({ok:false,error:'Access denied'},403);
    return json({company:id,value:h.db.all('SELECT p.slug,p.name,s.handle lead,p.status,p.health,p.now FROM projects p LEFT JOIN staff s ON s.id=p.lead_id ORDER BY p.slug')});
   }
   if(url.pathname==='/api/outcomes')return json({outcomes});
   const action=/^\/api\/companies\/([^/]+)\/actions$/.exec(url.pathname);
   if(action&&req.method==='POST'){
    const id=action[1],h=homes.get(id);if(!h||!grants.get(id))return json({error:'Access denied'},403);
    const command=await body();if(command.name!=='project_define'||Object.keys(command.args||{}).some(k=>!['slug','name','lead','status','health','now'].includes(k)))return json({error:'Dispatch/unsupported fixture action disabled'},403);
    commands.push({company:id,...command});
    const origin={company:id,companyLabel:companies.find(c=>c.id===id).name,registryRevision:'synthetic',principal:'synthetic-actor',request:String(++next)};
    let value,error;try{value=callTool({h,staffId:h.staff('actor').id},command.name,command.args);}catch(e){error=e.message;}
    if(delay)await new Promise(resolve=>held.push(resolve));
    outcomes.push({...origin,ok:!error,...(error?{error}:{value})});return json({origin});
   }
   if(url.pathname==='/'){
    let html=readFileSync(resolve(here,'../src/web/index.html'),'utf8');
    const bootstrap=`const projectLog=el('section',{'aria-label':'Fixture origin outcomes',style:'position:fixed;bottom:0;right:0;max-height:100px;overflow:auto;z-index:5;background:var(--panel);max-width:50vw'});document.body.append(projectLog);
const fixtureJSON=async(path,options)=>{const response=await fetch(path,options);const value=await response.json();if(!response.ok)throw Error(value.error||'Unavailable');return value;};
history.replaceState(null,'','#/projects');window.projectsFixture=configureCompanyManagement({companies:${JSON.stringify(companies)},readPaths:['state','projects'],
request:options=>fixtureJSON(options.path,{method:options.method,headers:{'content-type':'application/json'},body:options.body?JSON.stringify(options.body):undefined}),
read:(company,path,signal)=>fixtureJSON(path==='state'?'/fixture/state/'+company:'/api/companies/'+company+'/management/projects',{signal}),
onOutcome:outcome=>projectLog.append(el('p',{},outcome.message)),onError:error=>projectLog.append(el('p',{},error.message))});window.projectsFixture.context.select('openwatt');`;
    if(!html.includes('refresh().then(route);'))throw Error('Exact entry bootstrap marker missing');
    html=html.replace('refresh().then(route);',bootstrap);res.writeHead(200,{'content-type':'text/html'});return res.end(html);
   }
   const file=url.pathname.startsWith('/assets/')?url.pathname.slice(8):null;
   if(file&&assets.has(file)){res.writeHead(200,{'content-type':file.endsWith('.css')?'text/css':'text/javascript'});return res.end(readFileSync(resolve(here,'../src/web',file)));}
   return json({error:'Unknown fixture route'},404);
  }catch(error){if(!res.headersSent)json({error:error.message},400);else res.end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 return {url:'http://127.0.0.1:'+server.address().port,async close(){for(const done of held.splice(0))done();await new Promise(resolve=>server.close(resolve));for(const h of homes.values())h.db.raw.close();rmSync(home,{recursive:true,force:true});}};
}
if(process.argv.includes('--serve')){const fixture=await startProjectsFixture();console.log('Disposable synthetic project entry '+fixture.url);for(const event of ['SIGINT','SIGTERM'])process.once(event,async()=>{await fixture.close();process.exit();});}

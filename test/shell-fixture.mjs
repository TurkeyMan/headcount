// Self-contained fixture: exact delivered frontend, static data, no database or provider.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here=path.dirname(fileURLToPath(import.meta.url));
export function startFixture(frontend=path.resolve(here,'../src/web'),{composition=false}={}) {
  let legacyConversationReads=0,modelActionWrites=0;
  const person=(handle,name,state,extra={})=>({handle,name,display:name,kind:'agent',status:'active',state,
    positions:[{slug:'engineer',title:'Engineering',kind:'standing'}],model:{name:'gpt-6.1-terra',runtime:'codex',source:'session'},
    since:'2026-12-12T07:00:00Z',finished_at:null,waiting:[],rest:null,...extra});
  const staff=[person('morgan','Morgan','working',{ticket:'T-73',ticket_label:'Integration',ticket_title:'Review integration'}),
    person('riley','Riley','stopped'),person('input','Input request','needs_input',{waiting:[{who:'@manu',why:'decision',ref:'D-1',title:'Choose a fixture option',chat:'C-1'}]}),
    person('failed','Failed worker','failed'),person('paused','Paused worker','paused',{status:'paused'}),
    person('custom','Literal <b>custom</b> name with 120 characters '+ 'x'.repeat(75),'held',{name_custom:true}),
    ...Array.from({length:22},(_,i)=>person('finished-'+i,'Retired worker '+i,'retired',{status:'retired',ticket:'T-'+(100+i),finished_at:new Date(Date.UTC(2026,11,12,7,i)).toISOString()}))];
  const state={me:'manu',staff,org:[{slug:'engineer',title:'Engineering',kind:'standing',reports_to:null}],host:true,unread:3,decisions:[{id:'D-1',kind:'decision'}],accounts:[],retired:22};
  const ticket={ref:'T-73',title:'Fixture integration',short:'Integration',status:'in_progress',kind:'task',priority:'normal',assignee:'@morgan',now:'Check compact shell',total:0,done:0};
  const server=createServer((req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const json=(obj,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(obj));};
    if(url.pathname==='/fixture/metrics')return json({legacyConversationReads,modelActionWrites});
    if (url.pathname.startsWith('/api/')) {
      if(req.method==='POST') {
        if(['/api/tool/session_switch','/api/tool/session_handover'].includes(url.pathname))modelActionWrites++;
        if(url.pathname==='/api/tool/search')return json({ok:true,result:{articles:[],conversations:[],messages:[]}});
        if(url.pathname==='/api/tool/tags_list')return json({ok:true,result:[]});
        if(url.pathname==='/api/tool/decision_list')return json({ok:true,result:{asked_of_you:[],asked_by_you:[]}});
        return json({ok:false,error:'Fixture is read-only; no live writes'},403);
      }
      if(url.pathname==='/api/state')return json(state);
      if(url.pathname.startsWith('/api/staff/')) {
        const p=staff.find(p=>p.handle===decodeURIComponent(url.pathname.split('/').at(-1)));
        return json({...p,resolved:{model:'gpt-6.1-terra'},sessions:p?.handle==='morgan'?[{id:'S-1',status:'idle',runtime:'codex',model:'fixture-current',switching:{}}]:[],active:p?.handle==='morgan'?{session:'S-1',model:'fixture-current',provider:'codex',account:'fixture-account'}:null,dm:null,asking:[]});
      }
      if(url.pathname==='/api/model-options')return json({models:[{id:'fixture-target',name:'Synthetic target',provider:'codex',accounts:['fixture-account'],uses:1}]});
      if(url.pathname==='/api/session/S-1')return json({id:'S-1',status:'idle',runtime:'codex',model:'fixture-current',turns:0,switching:{},record_bytes:0});
      if(url.pathname==='/api/session/S-1/log')return json([]);
      if(url.pathname==='/api/session/S-1/record')return json({total:0,entries:[]});
      if(url.pathname==='/api/tickets')return json([ticket]);
      if(url.pathname==='/api/ticket/T-73')return json({...ticket,brief:'Fixture only',owner:'@manu',result:'',items:[],log:{total:0,entries:[]},depends_on:[],links:[],workdirs:[]});
      if(url.pathname==='/api/conversations'){legacyConversationReads++;return json([{id:'C-1',title:'Fixture conversation',kind:'chat',status:'open',messages:0,members:['@manu','@morgan'],tags:[]}]);}
      return json({error:'Unknown fixture route '+url.pathname},404);
    }
    const files={'/':'index.html','/assets/shell.js':'shell.js','/assets/shell.css':'shell.css'};
    if(composition)for(const name of ['personal-conversations.js','personal-conversations.css','message-state.js','message-panes.js','message-panes.css','message-renderer.js','message-workspace.js','company-context.js','company-selector.js','attention.js','attention.css','attention-binding.js','management-application.js','management-recovery.js','role-access.js','tickets.js','markdown.js','tickets.css'])files['/assets/'+name]=name;
    if(composition && url.pathname==='/fixture/bootstrap.js'){
      res.writeHead(200,{'content-type':'text/javascript'});return res.end(readFileSync(path.join(here,'shell-composition-bootstrap.js')));
    }
    if(!files[url.pathname])return json({error:'Unknown fixture file'},404);
    const file=files[url.pathname];
    res.writeHead(200,{'content-type':file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html'});
    let content=readFileSync(path.join(frontend,file),'utf8');
    if(composition && file==='index.html' && url.searchParams.get('composed')==='1'){
      content=content.replace('<script type="module">','<script type="module">\nimport {bootstrapShellFixture} from "/fixture/bootstrap.js";');
      const marker='refresh().then(route);';
      if(!content.includes(marker))throw Error('Exact fixture bootstrap marker absent');
      content=content.replace(marker,'refresh().then(()=>bootstrapShellFixture({shell,main,configureMessageWorkspace,configurePersonalConversationIndex,configureAttentionIndex,configureTickets,setInjectedContext,route,el,linkify}));');
    }
    res.end(content);
  });
  return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve({url:'http://127.0.0.1:'+server.address().port,close:()=>new Promise(r=>server.close(r))})));
}
if(process.argv.includes('--serve')){const fixture=await startFixture(process.argv[process.argv.indexOf('--serve')+1]);console.log(fixture.url);}

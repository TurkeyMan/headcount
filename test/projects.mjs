// Real project_define in disposable DB homes; synthetic D65 grants/envelopes and DOM model.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {mountProjects,projectSummaries} from '../src/web/projects.js';
import {createCompanyBinding} from '../src/web/company-binding.js';
import {documentModel} from './message-dom-model.js';
const root=mkdtempSync(join(tmpdir(),'projects-entry-'));process.env.HARNESS_HOME=root;
const {Harness}=await import('../src/harness.ts');const {DB}=await import('../src/db.ts');const {callTool}=await import('../src/tools.ts');
const companies=[{id:'openwatt',name:'OpenWatt'},{id:'beautifulcode',name:'BeautifulCode'}],homes=new Map(),commands=[],outcomes=[],serverOutcomes=[],proof=[];
let binding,view,holdWrite=false,releaseWrite,lostAck=false,deny=false,heldRead=null,sequence=0;
const doc=documentModel();globalThis.document=doc;
const host=doc.createElement('section'),sidebar=doc.createElement('section');doc.body.append(host,sidebar);
const trigger=async(node,type)=>{for(const fn of node.listeners.get(type)||[])await fn({type,target:node,preventDefault(){}});};
const click=label=>{const node=[...sidebar.querySelectorAll('button'),...host.querySelectorAll('button')].find(n=>n.textContent.startsWith(label));assert.ok(node,label);return trigger(node,'click');};
const fill=(field,value)=>{const input=host.querySelector('[name='+field+']');assert.ok(input,field);input.value=value;input.dispatchEvent({type:'input'});};
const submit=()=>trigger(host.querySelector('form'),'submit');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const check=(label,condition)=>{assert.ok(condition,label);proof.push(label);};
const rows=id=>homes.get(id).db.all('SELECT p.slug,p.name,s.handle lead,p.status,p.health,p.now FROM projects p LEFT JOIN staff s ON s.id=p.lead_id ORDER BY p.slug');
try{
 for(const company of companies){const dir=join(root,company.id);mkdirSync(dir);const h=new Harness(new DB(join(dir,'harness.db')));h.hire({handle:'actor',kind:'human'});homes.set(company.id,h);}
 const request=async({method,path,body})=>{
   if(method==='GET'){assert.equal(path,'/api/outcomes');return {outcomes:structuredClone(serverOutcomes)};}
   const id=/\/companies\/([^/]+)\/actions$/.exec(path)[1],h=homes.get(id);commands.push({company:id,...structuredClone(body)});
   const origin={company:id,companyLabel:companies.find(c=>c.id===id).name,registryRevision:'synthetic-grant',principal:'synthetic-actor',request:String(++sequence)};
   let value,error;try{value=callTool({h,staffId:h.staff('actor').id},body.name,body.args);}catch(e){error=e.message;}
   if(lostAck)throw Error('Synthetic lost ACK after accepted command');
   if(holdWrite)await new Promise(resolve=>{releaseWrite=resolve;});
   serverOutcomes.push({...origin,ok:!error,...(error?{error}:{value})});return {origin};
 };
 binding=createCompanyBinding({companies,request,readPaths:['projects'],
   read:async(id,path)=>{assert.equal(path,'projects');const value=rows(id);if(heldRead)await heldRead;if(deny)throw Error('Access denied');return {company:id,value};},
   onContext:company=>view?.setContext(company),onOutcome:item=>outcomes.push(item)});
 view=mountProjects({host,sidebarHost:sidebar,scope:binding.scope});
 binding.context.select('openwatt');view.setVisible(true);await view.refresh();
 check('Empty authorized company is explicitly empty',sidebar.textContent.includes('No projects'));
 await click('New project');fill('slug','same');fill('name','OpenWatt project');fill('now','Initial state');
 const form=host.querySelector('form');await view.refresh();check('Refresh preserves exact editor and typed input',host.querySelector('form')===form&&host.querySelector('[name=name]').value==='OpenWatt project');
 await submit();check('Create uses approved fields and omits unsupported create status/description',commands[0].name==='project_define'&&!('status'in commands[0].args)&&!('description'in commands[0].args));
 check('Create rendered from approved summary',sidebar.textContent.includes('OpenWatt project')&&rows('openwatt')[0].status==='active');
 homes.get('openwatt').db.run('UPDATE projects SET description=? WHERE slug=?','PRIVATE_DESCRIPTION_MARKER PRIVATE_TICKET_MARKER','same');
 await click('New project');fill('slug','same');fill('name','Accidental replacement');const beforeCollision=commands.length;await submit();
 check('Loaded existing ID cannot be overwritten through create',commands.length===beforeCollision&&host.textContent.includes('already exists'));
 await click('OpenWatt project · P:same');check('Existing project ID is stable/disabled',host.querySelector('[name=slug]').disabled);
 fill('now','Changed only now');await submit();assert.deepEqual(commands.at(-1).args,{slug:'same',now:'Changed only now'});proof.push('Edit omits unchanged fields');
 await click('OpenWatt project · P:same');fill('lead','missing-person');await submit();
 check('Rejected edit keeps exact input and safe error',host.querySelector('[name=lead]').value==='missing-person'&&host.textContent.includes('Project save failed. Check the entered values.'));
 fill('lead','PRIVATE_DESCRIPTION_MARKER PRIVATE_TICKET_MARKER');await submit();
 check('Raw rejection text never reaches project view or shared outcome',serverOutcomes.some(o=>String(o.error).includes('PRIVATE_DESCRIPTION_MARKER'))&&!/PRIVATE_DESCRIPTION_MARKER|PRIVATE_TICKET_MARKER/.test(host.textContent+JSON.stringify(outcomes)));
 fill('lead','actor');fill('name','Delayed OpenWatt');holdWrite=true;const pending=submit();await tick();
 check('Pending editor blocks duplicate submission',host.querySelector('button[type=submit]').disabled);await submit();
 binding.context.select('beautifulcode');view.setVisible(true);await view.refresh();
 releaseWrite();await pending;holdWrite=false;
 check('Accepted delayed result attributed only to origin',outcomes.at(-1).origin.companyId==='openwatt'&&outcomes.at(-1).status==='success'&&!host.textContent.includes('Delayed OpenWatt'));
 await click('New project');fill('slug','same');fill('name','BeautifulCode project');await submit();
 check('Colliding project slugs stay in separate DBs',rows('openwatt')[0].name==='Delayed OpenWatt'&&rows('beautifulcode')[0].name==='BeautifulCode project');
 await click('BeautifulCode project · P:same');fill('now','Unsaved Beta');const oldForm=host.querySelector('form'),oldSubmit=[...oldForm.listeners.get('submit')][0];
 binding.context.select('openwatt');view.setVisible(true);await view.refresh();binding.context.select('beautifulcode');view.setVisible(true);await view.refresh();
 const before=commands.length;await oldSubmit({preventDefault(){}});check('Retained detached editor cannot dispatch after ABA',commands.length===before);
 await click('BeautifulCode project · P:same');fill('now','Beta accepted through ABA');holdWrite=true;
 const betaPending=submit();await tick();binding.context.select('openwatt');view.setVisible(true);await view.refresh();
 binding.context.select('beautifulcode');view.setVisible(true);await view.refresh();
 check('Returning to pending origin retains input and duplicate lock',host.querySelector('[name=now]').value==='Beta accepted through ABA'&&host.querySelector('button[type=submit]').disabled);
 releaseWrite();await betaPending;holdWrite=false;await tick();
 check('Origin completion updates later activation status without replay',host.textContent.includes('Earlier save completed')&&host.querySelector('button[type=submit]').disabled);
 await click('BeautifulCode project · P:same');check('Explicit reopening reads saved values and unlocks only a fresh edit',host.querySelector('[name=now]').value==='Beta accepted through ABA'&&!host.querySelector('button[type=submit]').disabled);
 await click('New project');fill('slug','new');fill('name','Literal New Project');await submit();
 check('Literal new is created as an ordinary project slug',rows('beautifulcode').some(row=>row.slug==='new'));
 await click('Literal New Project · P:new');
 check('Literal new reopens fixed-ID edit rather than create',host.querySelector('[name=slug]').value==='new'&&host.querySelector('[name=slug]').disabled&&host.querySelector('[name=name]').value==='Literal New Project'&&host.querySelector('button[type=submit]').textContent==='Save changes');
 fill('now','Literal new edited');await submit();assert.deepEqual(commands.at(-1).args,{slug:'new',now:'Literal new edited'});proof.push('Literal new edit dispatches only its changed fields');
 await click('New project');fill('slug','independent-draft');fill('name','Independent create draft');
 await click('Literal New Project · P:new');fill('name','Unsaved literal edit');
 await click('New project');check('Create draft has separate identity from literal new edit',host.querySelector('[name=slug]').value==='independent-draft'&&!host.querySelector('[name=slug]').disabled&&host.querySelector('[name=name]').value==='Independent create draft');
 await click('Literal New Project · P:new');check('Literal new edit draft survives create/edit switching',host.querySelector('[name=slug]').value==='new'&&host.querySelector('[name=slug]').disabled&&host.querySelector('[name=name]').value==='Unsaved literal edit');
 binding.context.select('openwatt');view.setVisible(true);await view.refresh();binding.context.select('beautifulcode');view.setVisible(true);await view.refresh();
 check('Persisted selection after company ABA preserves literal new edit identity',host.querySelector('[name=slug]').value==='new'&&host.querySelector('[name=slug]').disabled&&host.querySelector('[name=name]').value==='Unsaved literal edit');
 await click('New project');check('Create draft remains independent after company ABA',host.querySelector('[name=slug]').value==='independent-draft'&&host.querySelector('[name=name]').value==='Independent create draft');
 await click('Literal New Project · P:new');fill('name','Literal New Project');fill('now','Literal edit pending');holdWrite=true;
 const literalPending=submit();await tick();await click('New project');const independentForm=host.querySelector('form');
 check('Pending literal-new edit does not lock independent create draft',!host.querySelector('button[type=submit]').disabled&&host.querySelector('[name=slug]').value==='independent-draft');
 releaseWrite();await literalPending;holdWrite=false;
 check('Completing literal-new edit preserves independent current form and input',host.querySelector('form')===independentForm&&host.querySelector('[name=slug]').value==='independent-draft'&&host.querySelector('[name=name]').value==='Independent create draft');
 await click('Literal New Project · P:new');fill('now','Literal second pending');holdWrite=true;
 const secondLiteralPending=submit();await tick();holdWrite=false;await click('New project');await submit();
 check('Create dispatch uses a separate interlock from pending literal-new edit',rows('beautifulcode').some(row=>row.slug==='independent-draft')&&commands.at(-1).args.slug==='independent-draft');
 releaseWrite();await secondLiteralPending;
 // A stale success captured before switch must not become the new company's list.
 let releaseRead;heldRead=new Promise(resolve=>{releaseRead=resolve;});const oldRead=view.refresh();binding.context.select('openwatt');heldRead=null;view.setVisible(true);await view.refresh();releaseRead();await oldRead;
 check('Held old-company list cannot repaint after switch',view.snapshot().companyId==='openwatt'&&sidebar.textContent.includes('Delayed OpenWatt')&&!sidebar.textContent.includes('BeautifulCode project'));
 deny=true;await view.refresh();check('Denied grant is unavailable, not empty company',!view.snapshot().authorized&&host.textContent.includes('Access denied')&&!sidebar.textContent.includes('No projects'));
 const deniedCount=commands.length;await click('New project');check('Denied control cannot dispatch',commands.length===deniedCount&&!host.querySelector('form'));
 deny=false;await view.refresh();await click('Delayed OpenWatt · P:same');fill('now','Accepted without ACK');lostAck=true;await submit();lostAck=false;
 check('Unknown ACK keeps input and explicit no-resend label',host.querySelector('[name=now]').value==='Accepted without ACK'&&host.textContent.includes('Outcome unknown for OpenWatt. Do not resend.'));
 const unknownCount=commands.length;await submit();check('Unknown acceptance never replays',commands.length===unknownCount&&host.querySelector('button[type=submit]').disabled);
 assert.throws(()=>projectSummaries([{slug:'leak',name:'x',lead:null,status:'active',health:'green',now:'',description:'secret'}]),/invalid/);
 check('Sensitive markers actually occur in raw tool response fixture',serverOutcomes.some(o=>String(o.value).includes('PRIVATE_DESCRIPTION_MARKER')&&String(o.value).includes('PRIVATE_TICKET_MARKER')));
 check('Only summary fields are rendered and raw command report is suppressed',outcomes.filter(o=>o.status==='success').every(o=>o.message.endsWith('Project saved'))&&!/PRIVATE_DESCRIPTION_MARKER|PRIVATE_TICKET_MARKER|Tickets:/.test(host.textContent+sidebar.textContent+JSON.stringify(outcomes)));
 const evidence={limits:['DOM model and synthetic protocol grants only','Actual disposable DB project_define, no production HTTP auth/native evidence'],checks:proof,commands,outcomes:outcomes.map(({origin,status,action,message})=>({origin,status,action,message})),rendered:{sidebar:sidebar.textContent,detail:host.textContent}};
 if(process.env.T140_REPORT)writeFileSync(process.env.T140_REPORT,JSON.stringify(evidence,null,2));
 console.log('PASS '+proof.length+' project list/create/edit/denial/pending/unknown/ABA/origin checks (DOM model + two DB existing tool layer)');
}finally{view?.dispose();binding?.dispose();for(const h of homes.values())h.db.raw.close();rmSync(root,{recursive:true,force:true});delete globalThis.document;}

// Actual reviewed backend HTTP + actual UI modules/entry functions in a DOM model.
// Synthetic principal/grants, cap zero; native/browser and production entitlement NOT qualified.
import assert from 'node:assert/strict';import {readFileSync,writeFileSync} from 'node:fs';import vm from 'node:vm';
import {startManagementBackend} from './t142-backend.mjs';
import {createManagementApplication} from '../src/web/management-application.js';
import {mountProjects} from '../src/web/projects.js';
import {loadRoleAccess,renderRoleUnavailable,scopedRoleRuntimePicker} from '../src/web/role-access.js';
import {documentModel} from './message-dom-model.js';
const fixture=await startManagementBackend(),doc=documentModel();globalThis.document=doc;
const host=doc.createElement('section'),side=doc.createElement('section'),log=doc.createElement('section');doc.body.append(host,side,log);
const proof=[],check=(name,value)=>{assert.ok(value,name);proof.push(name);};
const wait=async fn=>{const end=Date.now()+4000;while(!fn()){if(Date.now()>end)throw Error('Readiness failed');await new Promise(resolve=>setTimeout(resolve,10));}};
const trigger=async(node,type)=>{assert.ok(node,type+' target');for(const fn of node.listeners.get(type)||[])await fn({target:node,type,preventDefault(){}});};
const el=(tag,attrs,...kids)=>{const node=doc.createElement(tag);for(const [key,value]of Object.entries(attrs||{})){
 if(key==='value')node.value=value??'';else if(key==='checked'||key==='disabled'||key==='selected')node[key]=Boolean(value);else if(key==='class')node.className=value;
 else if(key.startsWith('on'))node.addEventListener(key.slice(2),value);else node.setAttribute(key,value);}
 for(const child of kids.flat(Infinity)){if(child==null||child===false)continue;if(typeof child==='object')node.append(child);else{const text=doc.createElement('span');text.textContent=String(child);node.append(text);}}
 if(tag==='select'&&!('value'in(attrs||{}))){const options=node.querySelectorAll('option');node.value=(options.find(o=>o.selected)||options[0])?.value||'';}return node;};
let view,binding,application,recoverBeforeCatch=false;
const readPaths=['state','positions','projects','accounts','role-editor/same-role','role-runtime/same-role','role-account-model/same-role?account=second'];
const submit=()=>trigger(host.querySelector('form'),'submit');
const fill=(name,value)=>{const input=host.querySelector('[name='+name+']');assert.ok(input,name);input.value=value;input.dispatchEvent({type:'input'});};
const click=async label=>{const b=[...side.querySelectorAll('button'),...host.querySelectorAll('button')].find(n=>n.textContent.startsWith(label));await trigger(b,'click');};
const choose=async id=>{binding.context.select(id);view.setVisible(true);await view.refresh();};
const outcomeReads=()=>fixture.http.filter(r=>r.path==='/api/outcomes').length;
try{
 application=createManagementApplication({request:fixture.request});application.mountOutcomes(log);
 binding=application.bind({companies:fixture.companies,read:fixture.read,readPaths,onContext:company=>view?.setContext(company),onOutcome:()=>{}});
 view=mountProjects({host,sidebarHost:side,scope:(destination,options)=>{
  const bound=binding.scope(destination,options);
  return {...bound,tool:async(name,args)=>{try{return await bound.tool(name,args);}catch(error){
    if(recoverBeforeCatch&&error.code==='OUTCOME_UNKNOWN'){
      recoverBeforeCatch=false;fixture.setActive(true);const o=error.observation;
      await application.recovery.check(JSON.stringify([o.origin.companyId,o.origin.key,o.operation]));
    }
    throw error;
  }}};
 },recoverySource:application.recovery,observations:application.tools.observations});
 await choose('openwatt');
 check('Actual D65 GET supplies selected-company project summary',side.textContent.includes('OpenWatt project')&&!side.textContent.includes('BeautifulCode project'));
 check('Same local project and role IDs exist independently',fixture.homes.get('openwatt').project('same').id===fixture.homes.get('beautifulcode').project('same').id&&fixture.homes.get('openwatt').position('same-role').id===fixture.homes.get('beautifulcode').position('same-role').id);
 await click('OpenWatt project · P:same');fill('now','Actual HTTP edit');await submit();
 check('Project form writes through actual gateway/tool/outcome HTTP',fixture.homes.get('openwatt').project('same').now==='Actual HTTP edit'&&fixture.homes.get('beautifulcode').project('same').now==='');
 fixture.grant('openwatt','projects','*',false);await view.refresh();
 check('Actual denied GET is unavailable rather than authorized empty',!view.snapshot().authorized&&host.textContent.includes('Access denied')&&!side.textContent.includes('No projects'));
 fixture.grant('openwatt','projects');await view.refresh();
 fixture.homes.get('beautifulcode').db.run('DELETE FROM projects');await choose('beautifulcode');
 check('Actual authorized empty GET remains distinct',side.textContent.includes('No projects')&&view.snapshot().authorized);
 await click('New project');fill('slug','same');fill('name','BeautifulCode project');await submit();
 check('Two matching slugs remain isolated after actual create',fixture.homes.get('beautifulcode').project('same').name==='BeautifulCode project'&&fixture.homes.get('openwatt').project('same').name==='OpenWatt project');
 await choose('openwatt');await click('OpenWatt project · P:same');fill('now','Pending origin HTTP');fixture.holdWrites(true);
 const pending=submit();await wait(()=>application.recovery.uncertainties().some(item=>item.state==='pending'));
 const oldControl=log.querySelectorAll('button').find(n=>n.textContent==='Check outcome');const oldRecovery=application.recovery.uncertainties().at(-1);
 const beforePendingReads=outcomeReads(),beforePendingWrites=fixture.commands.length;
 await trigger(oldControl,'click');
 check('Pending/no-ACK Check only rereads local ledger',outcomeReads()===beforePendingReads&&fixture.commands.length===beforePendingWrites);
 await choose('beautifulcode');fixture.holdWrites(false);fixture.releaseWrites();await pending;
 check('Accepted delayed outcome stays origin-labelled after switch',log.textContent.includes('OpenWatt')&&application.recovery.outcomes().some(o=>o.origin.companyId==='openwatt'&&o.status==='success')&&!host.textContent.includes('Pending origin HTTP'));
 await choose('openwatt');await click('OpenWatt project · P:same');fill('now','Late acknowledgement');fixture.setNextAck('hold');
 const late=submit();await wait(()=>fixture.pendingAcks===1);const lateRecord=application.recovery.uncertainties().at(-1);
 const beforeLateReads=outcomeReads();await assert.rejects(application.recovery.check(lateRecord.recoveryId),/pending/);
 check('Held late ACK cannot be guessed from server IDs',outcomeReads()===beforeLateReads&&!application.tools.observations().find(o=>o.operation===lateRecord.operation).serverOrigin);
 fixture.setActive(false);fixture.releaseAcks();await late;
 check('Actual revoked outcome read retains ACK-bound uncertainty',application.recovery.uncertainties().some(item=>item.recoveryId===lateRecord.recoveryId&&item.state==='unknown'&&item.reconcilable));
 fixture.setActive(true);await choose('beautifulcode');
 const beforeCheckWrites=fixture.commands.length;const status=await application.recovery.check(lateRecord.recoveryId);
 check('Late-ACK Check reads actual outcomes without dispatch/replay',status==='succeeded'&&fixture.commands.length===beforeCheckWrites);
 await choose('openwatt');await click('OpenWatt project · P:same');await wait(()=>!host.querySelector('button[type=submit]').disabled);
 check('Returning form consumes matching terminal history and fresh D65 summary',host.querySelector('[name=now]').value==='Late acknowledgement'&&host.textContent.includes('authorized summary refreshed'));
 await submit();check('Confirmed edit rebases without replay',fixture.commands.length===beforeCheckWrites);
 // Rejected raw tool details stay private to independently authorized legacy results.
 fill('lead','PRIVATE_DESCRIPTION_MARKER PRIVATE_TICKET_MARKER');fixture.setNextAck('hold');const rejected=submit();await wait(()=>fixture.pendingAcks===1);
 fixture.setActive(false);fixture.releaseAcks();await rejected;fixture.setActive(true);
 const rejectedRecord=application.recovery.uncertainties().at(-1);assert.equal(await application.recovery.check(rejectedRecord.recoveryId),'failed');
 await wait(()=>!host.querySelector('button[type=submit]').disabled);
 check('Known rejection Check preserves inputs and uses generic status',host.querySelector('[name=lead]').value==='PRIVATE_DESCRIPTION_MARKER PRIVATE_TICKET_MARKER'&&host.textContent.includes('inputs retained'));
 check('Raw project success/error markers never reach shared view or project text',!/PRIVATE_DESCRIPTION_MARKER|PRIVATE_TICKET_MARKER/.test(host.textContent+log.textContent));
 fill('lead','operator');fill('now','Terminal before form catch');recoverBeforeCatch=true;fixture.setNextAck('hold');
 const early=submit();await wait(()=>fixture.pendingAcks===1);fixture.setActive(false);fixture.releaseAcks();await early;
 await wait(()=>!host.querySelector('button[type=submit]').disabled);
 check('Terminal event before catch-installed form lock is consumed from history',host.querySelector('[name=now]').value==='Terminal before form catch'&&host.textContent.includes('authorized summary refreshed'));
 fill('now','Denied summary after Check');fixture.setNextAck('hold');const deniedSummary=submit();await wait(()=>fixture.pendingAcks===1);
 fixture.setActive(false);fixture.releaseAcks();await deniedSummary;fixture.setActive(true);
 const deniedSummaryRecord=application.recovery.uncertainties().at(-1);fixture.grant('openwatt','projects','*',false);
 assert.equal(await application.recovery.check(deniedSummaryRecord.recoveryId),'succeeded');await wait(()=>!view.snapshot().authorized);
 check('Known terminal Check cannot authorize a denied project summary',!host.querySelector('form')&&host.textContent.includes('Access denied'));
 fixture.grant('openwatt','projects');await view.refresh();await click('OpenWatt project · P:same');await wait(()=>!host.querySelector('button[type=submit]').disabled);
 check('Fresh authorized read enables only the retained matching form',host.querySelector('[name=now]').value==='Denied summary after Check');
 for(const fail of [false,true]){
  fill('now','Held summary '+fail);fixture.setNextAck('hold');const heldSummary=submit();await wait(()=>fixture.pendingAcks===1);
  fixture.setActive(false);fixture.releaseAcks();await heldSummary;fixture.setActive(true);
  const record=application.recovery.uncertainties().at(-1);fixture.holdNextRead('/api/companies/openwatt/management/projects');
  await application.recovery.check(record.recoveryId);await wait(()=>fixture.pendingReads===1);
  await choose('beautifulcode');await choose('openwatt');await click('OpenWatt project · P:same');await wait(()=>!host.querySelector('button[type=submit]').disabled);
  fixture.releaseReads(fail?Error('OLD SUMMARY ERROR'):undefined);await new Promise(resolve=>setImmediate(resolve));
  check('Held summary '+(fail?'error':'success')+' after ABA cannot overwrite fresh form',host.querySelector('[name=now]').value==='Held summary '+fail&&!host.textContent.includes('OLD SUMMARY ERROR'));
 }
 // Real grant-separated role reads and actual existing role form body.
 const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
 const fn=name=>{const found=new RegExp('^(?:async )?function '+name+'\\b[\\s\\S]*?^\\}', 'm').exec(html);assert.ok(found,name);return found[0];};
 const roleHost=doc.createElement('main');doc.body.append(roleHost);
 const env={companyBinding:binding,routeEpoch:1,contextReadAbort:new AbortController(),loadRoleAccess,renderRoleUnavailable,scopedRoleRuntimePicker,
  el,main:roleHost,S:await binding.scope({kind:'management',id:'state'}).read('state'),field:(label,control)=>el('label',{},label,control),list:value=>value.split(',').filter(Boolean),
  refresh(){},route(){},location:{hash:'#/roles/same-role'},linkify:value=>value,api(){throw Error('Legacy read forbidden');},tool(){throw Error('Legacy write forbidden');}};
 vm.createContext(env);vm.runInContext(['managementCalls','act','viewRoles'].map(fn).join('\n'),env);
 await env.viewRoles();
 check('Actual D65 null-root roles remain reachable in the role index',roleHost.querySelectorAll('a').some(node=>node.getAttribute('href')==='#/roles/same-role'));
 for(const [resource,target]of [['role-editor','same-role'],['role-runtime','same-role'],['accounts','*']]){
  fixture.grant('openwatt',resource,target,false);await env.viewRoles('same-role');
  check('Denied '+resource+' disables role Save without editable defaults',roleHost.textContent.includes('Role editing unavailable')&&roleHost.querySelectorAll('textarea').every(n=>n.disabled)&&roleHost.querySelectorAll('button').some(n=>n.textContent==='Save unavailable'&&n.disabled));
  fixture.grant('openwatt',resource,target);
 }
 await env.viewRoles('same-role');check('Authorized role details load separately through real HTTP',roleHost.textContent.includes('Side-context')&&!roleHost.textContent.includes('Role editing unavailable'));
 const selects=roleHost.querySelectorAll('select'),account=selects.find(s=>s.querySelectorAll('option').some(o=>o.value==='second'));
 const save=roleHost.querySelectorAll('button').find(n=>n.textContent==='Save');account.value='second';await trigger(account,'change');
 check('Missing exact role/account grant disables Save',save.disabled&&roleHost.textContent.includes('separate grant required'));
 fixture.grant('openwatt','role-account-model',JSON.stringify(['same-role','second']));await trigger(account,'change');
 check('Granted exact role/account permutation enables only resolved selection',!save.disabled&&roleHost.textContent.includes('Current role resolution'));
 const model=roleHost.querySelectorAll('input').find(n=>n.value==='claude-sonnet-5-5');model.value='';model.dispatchEvent({type:'input'});
 check('Counterfactual model clear remains unavailable',save.disabled&&roleHost.textContent.includes('Clearing a model override is unavailable'));
 model.value='claude-sonnet-5-5';model.dispatchEvent({type:'input'});account.value='first';await trigger(account,'change');
 account.value='';await trigger(account,'change');check('Counterfactual account clear remains unavailable',save.disabled&&roleHost.textContent.includes('Clearing an account override is unavailable'));
 account.value='first';await trigger(account,'change');
 for(const fail of [false,true]){
  fixture.holdNextRead('/api/companies/openwatt/management/role-account-model/same-role?account=second');
  account.value='second';const oldAccountRead=trigger(account,'change');await wait(()=>fixture.pendingReads===1);
  account.value='first';await trigger(account,'change');fixture.releaseReads(fail?Error('OLD ROLE ACCOUNT ERROR'):undefined);await oldAccountRead;
  check('Stale role/account '+(fail?'error':'success')+' cannot change the current selection',account.value==='first'&&!save.disabled&&!roleHost.textContent.includes('OLD ROLE ACCOUNT ERROR'));
 }
 const inputs=roleHost.querySelectorAll('input');inputs[1].value='Updated OpenWatt role';await trigger(save,'click');
 check('Existing role Save uses captured scoped target and approved fields',fixture.homes.get('openwatt').position('same-role').title==='Updated OpenWatt role'&&fixture.homes.get('beautifulcode').position('same-role').title==='BeautifulCode role');
 for(const fail of [false,true]){
  fixture.holdNextRead('/api/companies/openwatt/management/role-editor/same-role');const oldRoleRead=env.viewRoles('same-role');await wait(()=>fixture.pendingReads===1);
  binding.context.select('beautifulcode');binding.context.select('openwatt');env.routeEpoch++;roleHost.replaceChildren(el('p',{},'CURRENT NEUTRAL ROLE SURFACE'));
  fixture.releaseReads(fail?Error('OLD ROLE DETAIL ERROR'):undefined);await oldRoleRead;
  check('Held role detail '+(fail?'error':'success')+' after ABA cannot repaint',roleHost.textContent==='CURRENT NEUTRAL ROLE SURFACE');
 }
 // Lost ACK never invents a reconciliation origin or resends a write.
 await choose('openwatt');await click('OpenWatt project · P:same');
 fill('lead','operator');fill('now','Genuine lost ACK');fixture.setNextAck('drop');await submit();
 const missing=application.recovery.uncertainties().at(-1),beforeMissingReads=outcomeReads(),beforeMissingWrites=fixture.commands.length;
 await assert.rejects(application.recovery.check(missing.recoveryId),/Acknowledgement unavailable/);
 await trigger(oldControl,'click');
 check('Lost ACK and stale old Check never resend or target newer operation',outcomeReads()===beforeMissingReads&&fixture.commands.length===beforeMissingWrites&&application.tools.observations().some(o=>o.operation===missing.operation&&o.state==='unknown'&&!o.serverOrigin));
 await fixture.app.tick();check('Dispatch remains zero under actual cap-zero application',fixture.dispatches===0);
 check('One stable wrapper state is shared by messages and management',application.tools.observations().length===application.messages.observations().length&&binding.state===application.state);
 if(process.env.T142_REPORT)writeFileSync(process.env.T142_REPORT,JSON.stringify({checks:proof,http:fixture.http,commands:fixture.commands,rendered:{projects:host.textContent,roles:roleHost.textContent,outcomes:log.textContent},limits:['Synthetic credentials/grants only','Actual V508 CompanyApplication HTTP; legacy write-result entitlement NOT established','DOM model, native NOT RUN']},null,2));
 console.log('PASS '+proof.length+' actual V508 HTTP/shared recovery/Projects/role-grant scenarios; dispatch0, synthetic identity and DOM model only');
}finally{view?.dispose();binding?.dispose();application?.disposeView();await fixture.close();delete globalThis.document;}

// Actual entry functions with a small DOM model and explicit synthetic DTOs.
// No browser events/layout or production projection/authority claim.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createCompanyBinding} from '../src/web/company-binding.js';
import {createManagementApplication} from '../src/web/management-application.js';
import {loadRoleAccess,renderRoleUnavailable,scopedRoleRuntimePicker} from '../src/web/role-access.js';
import {documentModel} from './message-dom-model.js';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const script=html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
new vm.Script(script.replace(/^import .*;\s*$/gm,''));
const fn=name=>{const match=new RegExp('^(?:async )?function '+name+'\\b[\\s\\S]*?^\\}', 'm').exec(script);assert.ok(match,name);return match[0];};
assert.equal([...script.matchAll(/\bconfigureCompanyManagement\s*\(/g)].length,1,'ordinary startup never invokes binding');
const doc=documentModel(),host=doc.createElement('div');doc.body.append(host);globalThis.document=doc;
const events=[],actions=[],submitted=[],errors=[];const held=[];let hold=false;
const companies=[{id:'openwatt',name:'OpenWatt'},{id:'beautifulcode',name:'BeautifulCode'}];
const el=(tag,attrs,...kids)=>{const node=doc.createElement(tag);for(const [key,value] of Object.entries(attrs||{})){if(key==='value')node.value=value;else if(['disabled','checked','selected'].includes(key))node[key]=Boolean(value);else node.setAttribute(key,value);}for(const kid of kids.flat(Infinity)){if(kid==null)continue;if(typeof kid==='object')node.append(kid);else{const text=doc.createElement('span');text.textContent=String(kid);node.append(text);}}return node;};
const sandbox={createCompanyBinding,createManagementApplication,loadRoleAccess,renderRoleUnavailable,scopedRoleRuntimePicker,managementApplication:undefined,managementOutcomeHost:undefined,routeEpoch:0,document:doc,companyBinding:undefined,shell:{companyHost:host,viewHost:{parentElement:doc.body},setViewAvailable(){}},contextReadAbort:new AbortController(),S:null,
 setInjectedContext:company=>{events.push(company?.id||null);host.replaceChildren();},
 parts:()=>['roles','new'],api:async()=>{throw Error('Legacy API must not run while injected');},tool:async()=>{throw Error('Legacy write must not run');},
 runtimePicker:async()=>({account:el('select',{value:''}),model:el('input'),says:el('p'),modelValue:''}),
 el,main:doc.createElement('main'),field:(_label,node)=>node,
 act:(label,run)=>{actions.push({label,run});return [el('button',{},label),el('span')];},list:value=>value.split(',').filter(Boolean),
 location:{hash:'#/roles/new'},refresh:()=>{},route:()=>{},linkify:value=>value,
};
vm.createContext(sandbox);vm.runInContext(['configureCompanyManagement','managementCalls','viewRoles'].map(fn).join('\n'),sandbox);
const serverOutcomes=[];
const request=async options=>{
 if(options.method==='GET'){assert.equal(options.path,'/api/outcomes');return {outcomes:serverOutcomes};}
 submitted.push(options);
 const company=/\/companies\/([^/]+)\//.exec(options.path)[1];
 const origin={company,companyLabel:companies.find(c=>c.id===company).name,registryRevision:'synthetic',principal:'synthetic-actor',request:String(submitted.length)};
 serverOutcomes.push({...origin,ok:true,value:'Saved fixture role'});return {origin};
};
const read=async(company,path)=>{
 if(hold&&path==='state')await new Promise(resolve=>{held.push(resolve);});
 if(path==='state')return {company,value:{me:company,staff:[]}};
 if(path==='positions')return {company,value:[{slug:'same',title:'Existing role',kind:'standing',reports_to:'',occupants:[],can_manage:false}]};
 if(path==='role-editor/same')return {company,value:{slug:'same',description:'Explicit fixture description',role_prompt:'Explicit fixture prompt',expertise:[],context:[]}};
 if(path==='role-runtime/same')return {company,value:{slug:'same',model:'',account:'',worker_models:[],resolved:{account:'',account_source:'fixture',model:null,model_source:'fixture'}}};
 if(path==='accounts')return {company,value:{default:'',accounts:[]}};
 throw Error('Denied projection');
};
const binding=sandbox.configureCompanyManagement({companies,request,read,readPaths:['state','positions','accounts','role-editor/same','role-runtime/same'],onOutcome:()=>{},onError:error=>errors.push(error)});
try{
 assert.equal(events.at(-1),null);assert.ok(host.children.length,'selector attached after neutral invalidation');
 const selector=host.querySelector('select');selector.value='openwatt';selector.dispatchEvent({type:'change'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(sandbox.S.me,'openwatt');assert.equal(events.at(-1),'openwatt');assert.ok(host.children.length,'same selector reattached after valid transaction');
 await sandbox.viewRoles('same');assert.ok(actions.some(a=>a.label==='Save'));
 const create=actions.find(a=>a.label==='Save');
 const inputs=sandbox.main.querySelectorAll('input');inputs[0].value='same';inputs[1].value='OpenWatt role';
 await create.run();assert.equal(submitted.length,1);assert.equal(submitted[0].path,'/api/companies/openwatt/actions');
 assert.equal(submitted[0].body.name,'position_define');assert.equal(submitted[0].body.args.slug,'same');
 hold=true;binding.context.select('beautifulcode');assert.equal(events.at(-1),null);
 binding.context.select('openwatt');hold=false;
 // Release stale Beta and current Alpha reads together; only the current epoch may publish.
 for(const release of held)release();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(sandbox.S.me,'openwatt');
 await assert.rejects(create.run(),/Obsolete company action/);assert.equal(submitted.length,1,'detached old role action cannot mutate after ABA');
 assert.equal(errors.length,0);
 console.log('PASS actual optional entry/selector reattach, explicit state read, granted existing role form and stale captured action; no ordinary activation (DOM model only)');
}finally{binding.dispose();delete globalThis.document;}

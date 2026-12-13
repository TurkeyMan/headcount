// Actual picker submit closure: no provider/host calls; body parser is intentionally tied to current source.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const start=html.indexOf('    const submit = name => async () => {',html.indexOf('async function openModelDialog'));
const end=html.indexOf('    actions.append',start);
assert.ok(start>0&&end>start);
const code=html.slice(start,end);
const setup=(open,epoch)=>{
 const calls=[];
 const env={dialog:{open},epochAtOpen:1,contextEpoch:epoch,selected:{id:'fixture-model'},busy:false,actions:{querySelectorAll:()=>[]},account:{value:'fixture-account'},status:{},cancel:{},content:{querySelectorAll:()=>[]},session:{session:'S-1'},tool:async(name,args)=>{calls.push({name,args});return 'Queued';}};
 vm.createContext(env);vm.runInContext(code+';globalThis.commit=submit;',env);return {env,calls};
};
for(const [open,epoch] of [[false,1],[true,3]]){const x=setup(open,epoch);await x.env.commit('session_switch')();assert.equal(x.calls.length,0);}
const current=setup(true,1);await current.env.commit('session_switch')();await current.env.commit('session_switch')();
assert.equal(current.calls.length,1);assert.equal(current.calls[0].name,'session_switch');assert.equal(current.calls[0].args.session,'S-1');assert.equal(current.calls[0].args.model,'fixture-model');assert.equal(current.calls[0].args.account,'fixture-account');assert.equal(current.env.status.textContent,'Queued');
console.log('PASS actual picker action closure: closed/old epoch no write; current request captures exact session/model/account once; acknowledgement queued');

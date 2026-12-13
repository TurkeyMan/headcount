import assert from 'node:assert/strict';
import {documentModel} from './browser-dom-model.mjs';
import {readFileSync} from 'node:fs';
import {createMessageRenderer} from '../src/web/message-renderer.js';
import {createDestinationStore} from '../src/web/message-state.js';
import {mountAttention} from '../src/web/attention.js';
const doc=documentModel(),host=doc.createElement('div');doc.body.append(host);globalThis.document=doc;
let reads=0,writes=0,data={requests:[{id:'D-1',kind:'decision',question:'Fixture approval',status:'open'}],alerts:[{id:1,type:'fixture',body:'Literal <b>body</b>',origins:[]}],unreadAlerts:51,scope:{recipient:'@manu',companyId:'alpha',companyName:'Alpha'}};
const view=mountAttention({host,context:{id:'alpha',name:'Alpha'},adapter:{read:async()=>{reads++;return data;},markAllRead:async()=>{writes++;}},openOrigin(){},pollMs:100000});
try{
 await view.refresh();let labels=host.querySelectorAll('p').map(n=>n.textContent);
 assert.ok(labels.includes('fixture · unread'));assert.ok(labels.includes('Decision · D-1 · Fixture approval'));assert.ok(labels.includes('Literal <b>body</b>'));assert.equal(host.querySelectorAll('b').length,0);assert.equal(writes,0);
 data.alerts[0]={...data.alerts[0],created_at:'2026-12-12',urgent:true,read:true};await view.refresh();labels=host.querySelectorAll('p').map(n=>n.textContent);assert.ok(labels.includes('fixture · 2026-12-12 · urgent · read'));
 data.alerts[0]={id:1,type:'',body:'No invented timestamp',origins:[]};await view.refresh();assert.ok(host.querySelectorAll('p').some(n=>n.textContent==='unread'));
 assert.equal(writes,0);assert.ok(reads>=3);console.log('PASS actual Attention DOM formatting: absent/present timestamp, urgent/read, request unchanged, literal text, no implicit writes');
}finally{view.dispose();delete globalThis.document;}

const pane=doc.createElement('section');doc.body.append(pane);
const company={id:'alpha',name:'Alpha'},destination={kind:'conversation',id:'C-1',view:'chat'},store=createDestinationStore(),draft=store.draft(company,destination);
const bytes=readFileSync(new URL('./fixtures/browser-checker.png',import.meta.url));
const one=new File([bytes],'<b>draft</b>.png',{type:'image/png'}),two=new File([bytes],'retained.png',{type:'image/png'});
const first={file:one,name:one.name,url:URL.createObjectURL(one)},second={file:two,name:two.name,url:URL.createObjectURL(two)};
draft.state.files.push(first,second);draft.setText('Retained draft');let writesAfterRemove=0;
const mount=createMessageRenderer({read:async()=>({messages:[]}),write:async()=>{writesAfterRemove++;},pollMs:100000});
const ac=new AbortController(),rendered=mount({element:pane,destination,origin:{companyId:'alpha'},signal:ac.signal,isCurrent:()=>true,action:async fn=>fn(),draft});
try{
 const buttons=pane.querySelectorAll('button').filter(n=>n.textContent==='Remove');assert.equal(buttons.length,2);
 assert.equal(buttons[0].getAttribute('aria-label'),'Remove <b>draft</b>.png');assert.equal(pane.querySelectorAll('b').length,0);
 buttons[0].dispatchEvent({type:'click'});assert.equal(draft.state.files.length,1);assert.equal(draft.state.files[0],second);assert.equal(draft.state.text,'Retained draft');assert.equal(writesAfterRemove,0);
 console.log('PASS actual renderer Remove accessible literal filename and one-file retention/no send, using valid colored PNG');
}finally{rendered.dispose();URL.revokeObjectURL(first.url);URL.revokeObjectURL(second.url);}

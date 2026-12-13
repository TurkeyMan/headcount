import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHomeMessageTransport,installMessageWorkspace} from '../src/web/message-workspace.js';
import {createMessagePanes} from '../src/web/message-panes.js';
test('unavailable initial context is rejected before DOM access or subscriptions',()=>{
 let touched=0;
 const host={get ownerDocument(){touched++;throw new Error('DOM touched');}},store={subscribe(){touched++;throw new Error('Subscribed');}};
 for(const context of [null,undefined,{}, {id:''}, {id:42}]) {
  assert.throws(()=>createMessagePanes({host,context,store}),/Valid initial company context required/);
  assert.throws(()=>installMessageWorkspace({shell:{paneHost:host},company:context,store,transport:{}}),/Valid initial company context required/);
 }
 assert.equal(touched,0);
});
test('single-home adapter rejects mismatched origin for both reads and writes',async()=>{
 const calls=[],transport=createHomeMessageTransport({homeCompanyId:'alpha',readApi:(...args)=>calls.push(args),writeTool:(...args)=>calls.push(args)});
 assert.throws(()=>transport.read({companyId:'beta'},'state'),/another home/);
 assert.throws(()=>transport.write({companyId:'beta'},'conv_post',{}),/another home/);
 assert.equal(calls.length,0);
 const args={message:'origin'};transport.write({companyId:'alpha'},'conv_post',args);args.message='changed';
 assert.equal(calls[0][1].message,'origin');
 const abort=new AbortController();transport.read({companyId:'alpha'},'state',abort.signal);assert.equal(calls[1][1],abort.signal);
 assert.throws(()=>createHomeMessageTransport({}),/identity required/);
});

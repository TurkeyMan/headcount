import assert from 'node:assert/strict';
import { createHomeConversationAdapter } from '../src/web/personal-conversations.js';
const calls = [], signal = new AbortController().signal;
const adapter = createHomeConversationAdapter({homeCompanyId:'home',fetchPage:async(url,options)=>{
  calls.push({url,options});return {ok:true,json:async()=>({rows:[],hasMore:false,nextCursor:null})};
}});
await assert.rejects(adapter.page({id:'other'},{mode:'mine'},signal),/routing is unavailable/);
assert.equal(calls.length,0);
await adapter.page({id:'home'},{mode:'mine',query:'a & b',limit:40,cursor:undefined},signal);
assert.equal(calls[0].options.signal,signal);
assert.equal(new URL(calls[0].url,'http://fixture').searchParams.get('query'),'a & b');
assert.equal(new URL(calls[0].url,'http://fixture').searchParams.has('cursor'),false);
const denied = createHomeConversationAdapter({homeCompanyId:'home',fetchPage:async()=>({ok:false,json:async()=>({error:'Denied'})})});
await assert.rejects(denied.page({id:'home'},{mode:'mine'},signal),/Denied/);
assert.throws(()=>createHomeConversationAdapter({}),/binding required/);
console.log('PASS current-home adapter binding, encoding, abort propagation and server error');

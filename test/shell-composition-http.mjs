import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startFixture} from './shell-fixture.mjs';
const fixture=await startFixture(undefined,{composition:true});
try {
  const actual=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
  const ordinary=await(await fetch(fixture.url)).text();
  const composed=await(await fetch(fixture.url+'/?composed=1')).text();
  assert.equal(ordinary,actual,'ordinary entry must stay exact');
  assert.doesNotMatch(ordinary,/fixture-alpha|bootstrapShellFixture/);
  assert.equal(composed,actual.replace('<script type="module">','<script type="module">\nimport {bootstrapShellFixture} from "/fixture/bootstrap.js";').replace('refresh().then(route);','refresh().then(()=>bootstrapShellFixture({shell,main,configureMessageWorkspace,configurePersonalConversationIndex,configureAttentionIndex,configureTickets,setInjectedContext,route,el,linkify}));'));
  for(const name of ['shell.js','personal-conversations.js','message-panes.js','message-renderer.js','message-state.js','message-workspace.js','company-context.js','company-selector.js','attention.js','attention.css','attention-binding.js','tickets.js','markdown.js','tickets.css']) {
    const response=await fetch(fixture.url+'/assets/'+name);assert.equal(response.status,200,name);assert.match(response.headers.get('content-type'),name.endsWith('.css')?/text\/css/:/text\/javascript/);
  }
  assert.equal((await fetch(fixture.url+'/api/tool/conv_post',{method:'POST'})).status,403);
  console.log('PASS ordinary exact entry, explicit fixture-only bootstrap transform, no live writes, all composition module routes');
}finally{await fixture.close();}

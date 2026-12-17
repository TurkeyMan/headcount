// Run in the explicit T100+T101 entry-patch validation tree, never against live data.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), 't101-http-'));
const { Harness } = await import('../src/harness.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const h = new Harness();
h.definePosition({slug:'principal',title:'Principal',can_manage:true});
for (const handle of ['human','other','peer']) h.hire({handle,kind:'human',position:'principal'});
const mine=h.openConversation({by:h.staff('human').id,members:['peer'],title:'Mine'});
const outside=h.openConversation({by:h.staff('other').id,members:['peer'],title:'Old untagged needle'});
const reserve=createServer();await new Promise<void>(resolve=>reserve.listen(0,'127.0.0.1',resolve));
const port=(reserve.address() as {port:number}).port;await new Promise<void>(resolve=>reserve.close(()=>resolve()));
const web=startWeb(h,{me:'human',port});
try {
  let reply=await fetch(web.url+'/api/conversation-page');assert.equal(reply.status,200);
  assert.deepEqual((await reply.json()).rows.map((r:any)=>r.id),[`C-${mine}`]);
  reply=await fetch(web.url+'/api/conversation-page?mode=discover');assert.equal((await reply.json()).searchRequired,true);
  reply=await fetch(web.url+'/api/conversation-page?mode=discover&query=needle');
  const found=await reply.json();assert.equal(found.rows[0].id,`C-${outside}`);assert.equal(found.rows[0].snippet,undefined);
  for(const query of ['limit=101','mode=invalid','status=invalid','cursor=bad','query='+('x'.repeat(201))]) {
    assert.equal((await fetch(web.url+'/api/conversation-page?'+query)).status,400,query);
  }
  for(const name of ['personal-conversations.js','personal-conversations.css']) {
    reply=await fetch(web.url+'/assets/'+name);assert.equal(reply.status,200);assert.match(reply.headers.get('content-type')!,name.endsWith('.js')?/text\/javascript/:/text\/css/);
  }
  assert.equal((await fetch(web.url+'/assets/unlisted.js')).status,404);
  console.log('PASS isolated actual HTTP endpoint: bound Mine, search-first Discover, untagged lookup, bounds/errors and asset MIME/allowlist');
} finally {web.close();h.db.raw.close();}

import assert from 'node:assert/strict';
import {get} from 'node:http';
import {createChatsNormalFixture} from './fixtures/chats-normal.ts';
const fixture=await createChatsNormalFixture();
async function read(path:string,url=fixture.url){return new Promise<{status:number;value:any}>((done,bad)=>{
 const request=get(url+path,{headers:{connection:'close'}},response=>{let text='';response.setEncoding('utf8');response.on('data',data=>text+=data);response.once('error',bad);response.once('end',()=>{try{done({status:response.statusCode!,value:JSON.parse(text)});}catch(error){bad(error);}});});request.setTimeout(5000,()=>request.destroy(Error('Owned HTTP timeout')));request.once('error',bad);
});}
try{
 const alpha=await read('/api/company/t270-alpha/conversation-page'),beta=await read('/api/company/t270-beta/conversation-page');
 assert.equal(alpha.status,200);assert.equal(beta.status,200);
 assert.ok(alpha.value.rows.some((row:any)=>row.id==='C-1'&&row.title==='Alpha Alex chat'));assert.ok(!alpha.value.rows.some((row:any)=>row.id==='C-2'));
 assert.ok(beta.value.rows.some((row:any)=>row.id==='C-2'&&row.title==='Beta Bea chat'));assert.ok(!beta.value.rows.some((row:any)=>row.id==='C-1'));
 assert.ok(alpha.value.rows.some((row:any)=>row.status==='concluded'));assert.ok(beta.value.rows.some((row:any)=>row.status==='concluded'));
 assert.equal(alpha.value.rows.length,40);assert.equal(alpha.value.hasMore,true);
 const older=await read('/api/company/t270-alpha/conversation-page?cursor='+encodeURIComponent(alpha.value.nextCursor));
 assert.equal(older.status,200);assert.equal(new Set([...alpha.value.rows,...older.value.rows].map((row:any)=>row.id)).size,44);
 for(const company of ['t270-alpha','t270-beta']){
  const empty=await read('/api/company/'+company+'/conversation-page?mode=discover');assert.equal(empty.value.searchRequired,true);
  const found=await read('/api/company/'+company+'/conversation-page?mode=discover&query=hiddenneedle');assert.equal(found.value.rows.length,1);assert.equal(found.value.rows[0].id,'C-3');assert.deepEqual(found.value.rows[0].tags,[]);
  const state=await read('/api/company/'+company+'/state');assert.equal(state.value.me,company==='t270-alpha'?'alex':'bea');
 }
 const denied=await read('/api/company/unknown/conversation-page');assert.equal(denied.status,404);
 const legacy=await read('/api/conversation-page',fixture.legacyUrl);assert.equal(legacy.status,200);assert.ok(legacy.value.rows.some((row:any)=>row.title==='Legacy Alex chat'));
 console.log('PASS actual two-home HTTP: reused IDs, server-local Mine operators, concluded/default/page bounds, untagged Discover, unknown404 and no-registry legacy.');
}finally{await fixture.dispose();}

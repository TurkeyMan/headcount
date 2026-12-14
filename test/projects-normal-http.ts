import assert from 'node:assert/strict';
import {createProjectsNormalFixture} from './fixtures/projects-normal.ts';
const f=await createProjectsNormalFixture();
const read=async(id:string)=>{const r=await fetch(f.url+'/api/company/'+id+'/projects');assert.equal(r.status,200);return await r.json() as any[];};
try{
 const alpha=await read('t252-alpha');assert.equal(alpha.length,2);assert.deepEqual(Object.keys(alpha[0]).sort(),['slug','name','lead','status','health','now'].sort());assert.deepEqual(await read('t252-beta'),[]);
 const post=async(id:string,tool:string,args:any)=>fetch(f.url+'/api/company/'+id+'/tool/'+tool,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(args)});
 assert.equal((await post('t252-beta','project_define',{slug:'same',name:'Beta same'})).status,200);
 assert.equal((await read('t252-beta'))[0].name,'Beta same');assert.equal((await read('t252-alpha')).find(p=>p.slug==='same').name,'Alpha same');
 const blocked=await post('t252-beta','worker_spawn',{handle:'operator'});assert.equal(blocked.status,403);
 assert.equal((await fetch(f.url+'/api/company/missing/projects')).status,404);
 const manager=f.companies.get('t252-beta')!.h;manager.db.run("UPDATE projects SET health='invalid' WHERE slug='same'");
 assert.equal((await fetch(f.url+'/api/company/t252-beta/projects')).status,500);
 assert.equal((await read('t252-alpha')).length,2);
 console.log('PASS selected-company summary allowlist/empty/isolation/record-only create; denied runtime and unknown company; invalid summary is error not empty/fallback.');
}finally{await f.dispose();}

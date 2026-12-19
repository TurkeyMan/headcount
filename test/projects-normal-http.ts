import assert from 'node:assert/strict';
import {createProjectsNormalFixture} from './fixtures/projects-normal.ts';
const f=await createProjectsNormalFixture();
const read=async(id:string)=>{const r=await fetch(f.url+'/api/company/'+id+'/projects');assert.equal(r.status,200);return await r.json() as any[];};
try{
 const alpha=await read('t252-alpha');assert.equal(alpha.length,2);assert.deepEqual(Object.keys(alpha[0]).sort(),['slug','name','lead','status','health','now'].sort());assert.deepEqual(await read('t252-beta'),[]);
 const post=async(id:string,tool:string,args:any)=>fetch(f.url+'/api/company/'+id+'/tool/'+tool,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(args)});
 assert.equal((await post('t252-beta','project_define',{slug:'same',name:'Beta same'})).status,200);
 assert.equal((await read('t252-beta'))[0].name,'Beta same');assert.equal((await read('t252-alpha')).find(p=>p.slug==='same').name,'Alpha same');
 const account={installation_id:'800',enrollment_alias:'fixture-alpha',expected_generation:0,
   repositories:[{name:'example/alpha',id:'41',base:'main'}]};
 const bind={project:'same',account_id:1,repository_id:'41',base:'staging'};
 assert.equal((await post('t252-alpha','forge_account_stage',account)).status,200);
 assert.equal((await post('t252-alpha','forge_account_stage',{...account,installation_id:'801',enrollment_alias:'fixture-other'})).status,200);
 assert.equal((await post('t252-alpha','forge_project_repository_set',bind)).status,200);
 const forge=await fetch(f.url+'/api/company/t252-alpha/project/same/forge');
 assert.equal(forge.status,200);
 const json=await forge.text();
 assert.ok(!json.includes('fixture-alpha')&&!json.includes('credential_ref'));
 assert.equal(JSON.parse(json).accounts.length,2);
 assert.deepEqual(JSON.parse(json).repositories,[{account_id:1,repo_id:'41',name:'example/alpha',base:'staging',access:'read_write',clone_state:'pending',clone_error:null}]);
 assert.equal((await fetch(f.url+'/api/company/t252-beta/project/same/forge')).status,403);
 assert.equal((await fetch(f.url+'/api/company/t252-beta/forge/accounts')).status,403);
 assert.equal((await post('t252-beta','forge_project_repository_set',bind)).status,403);
 assert.equal((await post('t252-beta','forge_account_stage',account)).status,403);
 const blocked=await post('t252-beta','worker_spawn',{handle:'operator'});assert.equal(blocked.status,403);
 assert.equal((await fetch(f.url+'/api/company/missing/projects')).status,404);
 const manager=f.companies.get('t252-beta')!.h;manager.db.run("UPDATE projects SET health='invalid' WHERE slug='same'");
 assert.equal((await fetch(f.url+'/api/company/t252-beta/projects')).status,500);
 assert.equal((await read('t252-alpha')).length,2);
 console.log('PASS selected-company summary allowlist/empty/isolation/record-only create; denied runtime and unknown company; invalid summary is error not empty/fallback.');
}finally{await f.dispose();}

import assert from 'node:assert/strict';import {startProjectsFixture} from './projects-fixture.mjs';
const fixture=await startProjectsFixture();
try{
 const get=path=>fetch(fixture.url+path);
 const page=await (await get('/')).text();assert.ok(page.includes('window.projectsFixture=configureCompanyManagement'));
 for(const name of ['projects.js','projects.css','company-binding.js','company-message-transport.js'])assert.equal((await get('/assets/'+name)).status,200);
 for(const company of ['openwatt','beautifulcode']){
  const response=await get('/api/companies/'+company+'/management/projects');assert.equal(response.status,200);const body=await response.json();assert.equal(body.company,company);assert.equal(body.value[0].slug,'same');assert.equal(body.value[0].name,company==='openwatt'?'OpenWatt project':'BeautifulCode project');assert.deepEqual(Object.keys(body.value[0]).sort(),['slug','name','lead','status','health','now'].sort());
 }
 assert.equal((await get('/api/companies/openwatt/management/projects?extra=1')).status,400);
 assert.equal((await fetch(fixture.url+'/api/companies/openwatt/management/projects',{method:'POST'})).status,405);
 await fetch(fixture.url+'/fixture/control',{method:'POST',body:JSON.stringify({company:'openwatt',grant:false})});
 const denied=await get('/api/companies/openwatt/management/projects');assert.equal(denied.status,403);assert.deepEqual(await denied.json(),{ok:false,error:'Access denied'});
 assert.equal((await get('/api/companies/unknown/management/projects')).status,403);
 assert.equal((await get('/api/companies/beautifulcode/management/projects')).status,200);
 console.log('PASS exact-entry fixture assets, two disposable D65 summary envelopes, field allowlist, denied/query/method behavior (synthetic grants only)');
}finally{await fixture.close();}

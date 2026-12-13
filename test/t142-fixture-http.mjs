import assert from 'node:assert/strict';import {startT142Fixture} from './t142-fixture.mjs';
const fixture=await startT142Fixture();
try{
 const source=await(await fetch(fixture.url)).text();assert.ok(source.includes('window.t142={binding:configureCompanyManagement'));
 const imports=[...source.matchAll(/from "(\/assets\/[^\"]+)"/g)].map(m=>m[1]);
 for(const path of imports){const reply=await fetch(fixture.url+path);assert.equal(reply.status,200,path);assert.match(reply.headers.get('content-type'),/javascript/);}
 for(const name of ['management-recovery.js','management-application.js','role-access.js'])assert.equal((await fetch(fixture.url+'/assets/'+name)).status,200);
 const summary=await(await fetch(fixture.url+'/api/companies/openwatt/management/projects')).json();assert.equal(summary.company,'openwatt');assert.equal(summary.value[0].name,'OpenWatt project');assert.ok(!JSON.stringify(summary).includes('PRIVATE_'));
 await fetch(fixture.url+'/fixture/control',{method:'POST',body:JSON.stringify({company:'openwatt',resource:'projects',enabled:false})});
 assert.equal((await fetch(fixture.url+'/api/companies/openwatt/management/projects')).status,403);
 assert.equal((await fetch(fixture.url+'/api/companies/beautifulcode/management/projects')).status,200);
 assert.equal((await fetch(fixture.url+'/assets/unknown.js')).status,404);
 await fixture.app.tick();assert.equal(fixture.dispatches,0);
 console.log('PASS prepared exact-entry imports/assets and real scoped V508 summary/denial on one owned cap-zero HTTP fixture; native NOT RUN');
}finally{await fixture.close();}

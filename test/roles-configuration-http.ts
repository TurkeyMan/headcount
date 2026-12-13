import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createRolesConfigurationFixture} from './fixtures/roles-configuration.ts';
const fixture=await createRolesConfigurationFixture();
try{
 const normal=await fetch(fixture.url);assert.equal(normal.status,200);assert.match(await normal.text(),/shell\.setSidebar\('roles',listEl\)/);
 const scoped=await fetch(fixture.scopedUrl);assert.equal(scoped.status,200);assert.match(await scoped.text(),/window\.t248=/);
 const read=(path:string)=>fetch(fixture.scopedUrl+'/api/companies/openwatt/management/'+path);
 let result=await read('positions');assert.equal(result.status,200);const positions=await result.json();assert.ok(JSON.stringify(positions).includes('OpenWatt role'));assert.ok(!JSON.stringify(positions).includes('GRANTED_ROLE_PROMPT'));
 fixture.scoped.grant('openwatt','role-editor','same-role',false);assert.equal((await read('role-editor/same-role')).status,403);assert.equal((await read('positions')).status,200);
 fixture.scoped.grant('openwatt','positions','*',false);assert.equal((await read('positions')).status,403);
 for(const file of ['shell.js','shell.css','panel-resizer.js','role-access.js','role-create.js'])assert.equal((await fetch(fixture.scopedUrl+'/assets/'+file)).status,200,file);
 assert.equal(fixture.scoped.dispatches,0);assert.equal(fixture.scoped.commands.length,0);
 console.log('PASS normal/scoped served entry, current assets, independent basic/editor grants and no dispatch/write; owned process home set before product imports');
}finally{await fixture.close();assert.equal(existsSync(fixture.root),false);}

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const start=html.indexOf('const localKey ='),end=html.indexOf('/** Text retains',start);
assert.ok(start>0&&end>start);
const bytes=new Map<string,string>([['harness:draft:conv:C-1','Unattributed legacy'],['harness:draft:dm:peer','Old DM']]);
const storage={getItem:(key:string)=>bytes.get(key)??null,setItem:(key:string,value:string)=>bytes.set(key,value),removeItem:(key:string)=>bytes.delete(key)};
function page(company:string|null){const scope:any={COMPANY:company,localStorage:storage};runInNewContext(html.slice(start,end)+';globalThis.memory=local;',scope);return scope.memory;}
const alpha=page('alpha'),beta=page('beta'),legacy=page(null);
for(const key of ['draft:conv:C-1','draft:dm:peer']){
 assert.equal(alpha.get(key),null);assert.equal(beta.get(key),null);
 alpha.set(key,'Alpha text');beta.set(key,'Beta text');
 assert.equal(page('alpha').get(key),'Alpha text');assert.equal(page('beta').get(key),'Beta text');
 // A completion still owns Alpha even after another page has become visible.
 alpha.set(key,'');assert.equal(alpha.get(key),null);assert.equal(beta.get(key),'Beta text');
}
assert.equal(legacy.get('draft:conv:C-1'),'Unattributed legacy');assert.equal(legacy.get('draft:dm:peer'),'Old DM');
assert.equal(bytes.get('harness:draft:conv:C-1'),'Unattributed legacy');
alpha.set('draft:conv:C-1','Shared sidechat');assert.equal(alpha.get('draft:conv:C-1'),'Shared sidechat');assert.equal(alpha.get('draft:dm:peer'),null);
alpha.set('member-tab','context');assert.equal(beta.get('member-tab'),'context');
const special=page('alpha:other');special.set('draft:conv:C-1','Distinct ID');assert.equal(alpha.get('draft:conv:C-1'),'Shared sidechat');
console.log('PASS actual browser storage: colliding company IDs/destinations isolated, return/reload and captured clear, legacy bytes retained and UI memory unchanged.');

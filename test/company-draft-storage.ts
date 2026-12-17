import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const html=readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const start=html.indexOf('const localKey ='),end=html.indexOf('/** Text retains',start);
assert.ok(start>0&&end>start);
const bytes=new Map<string,string>([['harness:draft:conv:C-1','Unattributed legacy'],['harness:draft:dm:peer','Old DM']]);
const storage={getItem:(key:string)=>bytes.get(key)??null,setItem:(key:string,value:string)=>bytes.set(key,value),removeItem:(key:string)=>bytes.delete(key)};
const userStorage = html.slice(html.indexOf('const userStorage ='), html.indexOf('const userHeaders ='));
function page(company: string | null, user?: string) {
  const scope: any = { COMPANY: company, SERVE_USER: user, localStorage: storage };
  runInNewContext(userStorage + html.slice(start,end) + ';globalThis.memory=local;', scope);
  return scope.memory;
}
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
const signedIn = page('alpha', '11'), otherUser = page('alpha', '12');
assert.equal(signedIn.get('draft:conv:C-1'), null, 'legacy drafts do not belong to a signed-in user');
signedIn.set('draft:conv:C-1', 'Private text');
assert.equal(page('alpha', '11').get('draft:conv:C-1'), 'Private text');
assert.equal(otherUser.get('draft:conv:C-1'), null);
assert.equal(page('beta', '11').get('draft:conv:C-1'), null);
const special=page('alpha:other');special.set('draft:conv:C-1','Distinct ID');assert.equal(alpha.get('draft:conv:C-1'),'Shared sidechat');
// Exercise the actual async send snapshot: another page is visible and a later
// edit-away-and-back has the same text but a newer revision, so it must survive.
const sendStart=html.indexOf('async function postDraft('),sendEnd=html.indexOf('/** Images pasted',sendStart);
assert.ok(sendStart>0&&sendEnd>sendStart);
const draft={text:'Shared sidechat',revision:0,items:[],sending:false,error:''};let release!:()=>void,began!:()=>void;
const waitForPost=()=>new Promise<void>(done=>began=done);let started=waitForPost();
const sendScope:any={local:alpha,chatDraft:()=>draft,drawDrafts(){},URL,post:()=>{began();return new Promise<void>(done=>release=done);},tray:{take:async()=>[]}};
runInNewContext(html.slice(sendStart,sendEnd)+';globalThis.send=()=>postDraft("conv:C-1",tray,post);',sendScope);
const sending=sendScope.send();await started;beta.set('draft:conv:C-1','Beta after navigation');draft.revision+=2;
release();await sending;assert.equal(draft.text,'Shared sidechat');assert.equal(alpha.get('draft:conv:C-1'),'Shared sidechat');assert.equal(beta.get('draft:conv:C-1'),'Beta after navigation');
started=waitForPost();const unchanged=sendScope.send();await started;release();await unchanged;assert.equal(alpha.get('draft:conv:C-1'),null);assert.equal(beta.get('draft:conv:C-1'),'Beta after navigation');assert.equal(legacy.get('draft:conv:C-1'),'Unattributed legacy');
console.log('PASS actual browser storage: colliding company IDs/destinations isolated, return/reload and captured clear, legacy bytes retained and UI memory unchanged.');

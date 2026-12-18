// Integration regression checks for the asynchronous Session and Context views.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
const html = readFileSync(process.argv[2] || new URL('../src/web/index.html', import.meta.url), 'utf8');
const script = html.match(/<script(?: type="module")?>([\s\S]*)<\/script>/);
assert.ok(script, 'Expected an inline classic or module application script');
// Imports are not executed by this extracted-body harness; full module syntax is checked separately.
new Script(script[1].replace(/^import .*;\r?$/gm, ''));
const begin = html.indexOf('    let loads = 0;'), end = html.indexOf('    // T-7: move a live session', begin);
assert.ok(begin >= 0 && end > begin);
const source = html.slice(begin, end);
const factory = new Function('api','d','info','spendChip','cacheLine','ticketRef','linkify','el','body','log','KIND','RKIND','when','mb','isCurrent','progress','syncFolders','syncStop',
  `let current='S-1',view='log',count=-1; ${source}
   return {load, select(id){current=id;count=-1}, show(v){view=v;count=-1}};`);
const setup = () => {
  const pending: {path:string; resolve:(value:unknown)=>void}[] = [], metadata:string[] = [], transcripts:unknown[][] = [];
  const updates: unknown[] = [], folders: string[] = [];
  let currentRoute = true;
  const d = {sessions:[{id:'S-1',cache:'old1'},{id:'S-2',cache:'old2'}]};
  const noop = () => null;
  const controls = factory((path:string) => new Promise(resolve=>pending.push({path,resolve})),d,{replaceChildren:noop},noop,
    (s:{id:string;cache:string})=>metadata.push(`${s.id}:${s.cache}`),noop,noop,(...args:unknown[])=>args,
    {scrollHeight:20,scrollTop:0,clientHeight:100},{replaceChildren:(...args:unknown[])=>transcripts.push(args),append:noop},{},{text:()=>''},noop,noop,
    () => currentRoute,{update:(value:unknown)=>updates.push(value)}, (session: {id: string}) => folders.push(session.id), noop);
  const reply = (offset:number,id:string,cache:string,record=false) => {
    assert.equal(pending[offset].path,`session/${id}`);
    pending[offset].resolve({id,cache,switching:{},runtime:'codex',progress:{summary:cache}});
    assert.equal(pending[offset+1].path,`session/${id}/${record?'record':'log'}?tail=400`);
    pending[offset+1].resolve(record ? {total:0,entries:[]} : []);
  };
  return {...controls,pending,metadata,transcripts,updates,folders,d,reply,leave(){currentRoute=false;}};
};
{
  const x=setup(), a=x.load(); x.select('S-2'); const b=x.load();
  x.reply(2,'S-2','new2'); await b; x.reply(0,'S-1','late1'); await a;
  assert.deepEqual(x.metadata,['S-2:new2']); assert.equal(x.d.sessions[0].cache,'old1');
  assert.deepEqual(x.updates,[{summary:'new2'}]);
  assert.deepEqual(x.folders,['S-2']);
}
{
  const x=setup(), a=x.load(), b=x.load(); x.reply(2,'S-1','newest'); await b; x.reply(0,'S-1','older'); await a;
  assert.deepEqual(x.metadata,['S-1:newest']);
}
{
  const x=setup(), a=x.load(); x.reply(0,'S-1','first'); await a;
  const before=x.transcripts.length, b=x.load(); x.reply(2,'S-1','metadata-only'); await b;
  assert.deepEqual(x.metadata,['S-1:first','S-1:metadata-only']); assert.equal(x.transcripts.length,before);
}
{
  const x=setup(), activity=x.load(); x.show('record'); const record=x.load();
  x.reply(2,'S-1','record-new',true); await record; x.reply(0,'S-1','activity-late'); await activity;
  assert.deepEqual(x.metadata,['S-1:record-new']); assert.equal(x.transcripts.length,1);
  const sameCount=x.load(); x.reply(4,'S-1','record-metadata',true); await sameCount;
  assert.deepEqual(x.metadata,['S-1:record-new','S-1:record-metadata']); assert.equal(x.transcripts.length,1);
}
{
  const x=setup(), a=x.load(); x.select('S-2'); const b=x.load(); x.select('S-1'); const a2=x.load();
  x.reply(4,'S-1','latest-A'); await a2; x.reply(2,'S-2','late-B'); await b; x.reply(0,'S-1','old-A'); await a;
  assert.deepEqual(x.metadata,['S-1:latest-A']); assert.equal(x.d.sessions[1].cache,'old2');
}
{
  const x=setup(), a=x.load(); x.pending[0].resolve({id:'S-2',cache:'wrong'}); x.pending[1].resolve([]); await a;
  assert.deepEqual(x.metadata,[]); assert.equal(x.transcripts.length,0);
}
{
  const x=setup(), a=x.load(); x.leave(); x.reply(0,'S-1','off-route'); await a;
  assert.deepEqual(x.metadata,[]); assert.deepEqual(x.updates,[]); assert.deepEqual(x.folders,[]); assert.equal(x.transcripts.length,0);
}

console.log('PASS integration UI: Session selection and route races, overlapping polls, unchanged transcript metadata, wrong response ID and inline syntax');

const staffBegin = script[1].indexOf('async function viewStaff(');
const staffEnd = script[1].indexOf('// ── conversations ──', staffBegin);
assert.ok(staffBegin >= 0 && staffEnd > staffBegin);
const effortBegin = script[1].indexOf('const CLAUDE_EFFORT_HINT');
const effortEnd = script[1].indexOf('function workerProgressLine(', effortBegin);
assert.ok(effortBegin >= 0 && effortEnd > effortBegin);
const staffView = new Script(`${script[1].slice(effortBegin, effortEnd)}\n${script[1].slice(staffBegin, staffEnd)}\nviewStaff`);
{
  const location = { hash: '' }, sessionRequests: { path: string; resolve: (value: unknown) => void }[] = [];
  const homes: string[] = [];
  const staffData = {
    active: { active: { session: 'S-1' }, sessions: [{ id: 'S-2' }, { id: 'S-1' }] },
    finished: { active: null, sessions: [{ id: 'S-4' }, { id: 'S-3' }] },
  };
  class Element {
    isConnected = false;
    tag: string;
    children: unknown[];
    constructor(tag: string, children: unknown[]) {
      this.tag = tag;
      this.children = children.flat(Infinity);
    }
    append(...children: unknown[]) {
      this.children.push(...children);
      const readHomes = (child: unknown): string[] => {
        if (!(child instanceof Element)) return [];
        return child.tag === 'code' ? [String(child.children[0])] : child.children.flatMap(readHomes);
      };
      homes.push(...children.flatMap(readHomes));
    }
  }
  let mounted: Element[] = [];
  const harness = {
    location, routeEpoch: 0, contextEpoch: 0, contextReadAbort: new AbortController(),
    companyBinding: null, messageWorkspace: null,
    document: { body: { classList: { toggle() {} } } },
    local: { set() {} }, parts: () => location.hash.slice(2).split('/'),
    STATE_HELP: {}, STATE_LABEL: {}, linkify: (text: string) => text,
    mountStartbar: () => null,   // T-222: the start-failure banner is not under test here
    memoryTable: async () => {},   // memory tables have their own browser test
    main: {
      replaceChildren(...children: Element[]) {
        for (const child of mounted) child.isConnected = false;
        for (const child of children) child.isConnected = true;
        mounted = children;
      },
    },
    el: (tag: string, _attrs: unknown, ...children: unknown[]) => new Element(tag, children),
    managementCalls: () => ({ api: async (path: string) => {
      if (path.startsWith('session/')) return new Promise(resolve => sessionRequests.push({ path, resolve }));
      const handle = path.slice('staff/'.length) as keyof typeof staffData;
      assert.equal(path, `staff/${handle}`);
      assert.ok(staffData[handle]);
      return {
        handle, kind: 'agent', name: handle, positions: [], state: 'idle', resolved: {}, runtime: {},
        reports_to: [], reports: [], tickets: [], owned: [], context: { personal: [], positions: [], projects: [] },
        ...staffData[handle],
      };
    } }),
  };
  const viewStaff = staffView.runInNewContext(harness) as (handle: string, tab: string) => Promise<void>;
  async function navigate(handle: keyof typeof staffData) {
    location.hash = `#/team/${handle}/context`;
    harness.routeEpoch++;
    const rendered = viewStaff(handle, 'context');
    await setImmediate(); // Let the staff read resume and start its session detail request.
    return { rendered };
  }
  const active = await navigate('active');
  assert.equal(sessionRequests[0]?.path, 'session/S-1');
  sessionRequests[0].resolve({ id: 'S-1', home: '/fixture/active-home' });
  await active.rendered;
  assert.deepEqual(homes, ['/fixture/active-home']);

  const slow = await navigate('active');
  assert.equal(sessionRequests[1]?.path, 'session/S-1');
  const finished = await navigate('finished');
  assert.equal(sessionRequests[2]?.path, 'session/S-4');
  sessionRequests[2].resolve({ id: 'S-4', home: '/fixture/latest-home' });
  await finished.rendered;
  assert.deepEqual(homes, ['/fixture/active-home', '/fixture/latest-home']);

  sessionRequests[1].resolve({ id: 'S-1', home: '/fixture/stale-home' });
  await slow.rendered;
  assert.deepEqual(homes, ['/fixture/active-home', '/fixture/latest-home']);
}

console.log('PASS integration UI: Context requests the active session, falls back to the latest, and discards a stale home after navigation');

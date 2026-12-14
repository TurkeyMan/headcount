import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import vm from 'node:vm';
const ref=process.argv.find(arg=>arg.startsWith('--source-ref='))?.slice(13);
const source=ref?execFileSync('git',['show',ref+':src/web/index.html'],{encoding:'utf8'}):readFileSync(new URL('../src/web/index.html',import.meta.url),'utf8');
const slice=(start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));
let rows=[],id=0,mounted;
const c=vm.createContext({COMPANY:'alpha',API:'/api/company/alpha/',PAGE_ID:'page',contextEpoch:1,injectedContext:undefined,companyBinding:null,normalProjects:null,
 location:{hash:'#/projects/a'},crypto:{randomUUID:()=>String(++id)},inFlightWrites:new Map(),
 journal:{read:()=>rows,write:fn=>{rows=fn(rows);},tryWrite:fn=>{rows=fn(rows);return true;}},
 fetch:async()=>({ok:false,status:502,text:async()=>'{cut-off'}),renderUnknownWrites(){},writeRefs:args=>args.slug||args.ticket,
 el:()=>({}),mountProjects:options=>{mounted=options;return {setContext(){}};},shell:{viewHost:{append(){}},setSidebar(){},setViewAvailable(){}},
 api(){throw Error('No read expected');},console});
vm.runInContext(slice('async function tool(', '// Write journal')+'\n'+slice('const acceptTool =','const acceptRoute =')+'\n'+slice('async function sendWrite(', '// Leaving the page')+'\n'+slice('function mountNormalProjects(', 'let memberPresentation;'),c);
c.mountNormalProjects({id:'alpha',name:'Alpha'});
await assert.rejects(mounted.scope().tool('project_define',{slug:'b',name:'Project B'}),/Outcome unknown/);
assert.equal(rows.length,1);assert.equal(rows[0].route,'#/projects/b');assert.equal(rows[0].company,'alpha');assert.equal(rows[0].state,'unknown');
rows=[];await assert.rejects(mounted.scope().tool('project_define',{slug:'new',name:'Create target'}),/Outcome unknown/);assert.equal(rows[0].route,'#/projects/new');
rows=[];c.location.hash='#/tickets/T-3';await assert.rejects(c.tool('ticket_note',{ticket:3}),/Outcome unknown/);assert.equal(rows[0].route,'#/tickets/T-3');
console.log('PASS actual normal Project scope + journal: selected B and typed creation target override stale A; generic writes retain current-route default, unknown is never replayed.');

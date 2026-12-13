// Synthetic SQLite + in-process/owned loopback only; no child/provider/native execution.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { createCompanyTransport } from '../src/company-transport.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { callTool } from '../src/tools.ts';
import { createCompanyMessageState, createCompanyMessageTransport, createCompanyMessageHttpTransport } from '../src/web/company-message-transport.js';

const root = realpathSync.native(mkdtempSync(join(process.cwd(), '..', '.t92-pane-bridge-')));
const homes = new Map(), sessions = new Map();
let cases = 0, allowed = true, grants = false, alphaOnly = false, writes = 0, pause, started, pauseRelease, extraLogTarget;
const pass = name => console.log(`PASS ${++cases} ${name}`);
let server;
try {
  for (const company of ['alpha', 'beta']) {
    const home = join(root, company); mkdirSync(home);
    const h = new Harness(new DB(new CompanyContext(home, company)));
    h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', reports_to: 'manager' });
    const operator = h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
    h.hire({ handle: 'peer', kind: 'human', position: 'manager' });
    const ticket = h.createTicket({ by: operator.id, title: `Synthetic ${company}` });
    const worker = h.spawnWorker({ by: operator.id, position: 'worker', ticket_id: ticket });
    const session = h.activeSession(h.staff(worker.worker).id);
    sessions.set(company, session.id);
    mkdirSync(h.context.logsDir, { recursive: true });
    writeFileSync(join(h.context.logsDir, `S-${session.id}.log`), `[2026-12-12T00:00:00.000Z] PROMPT synthetic ${company}\ncontinued\n`);
    h.openConversation({ by: operator.id, members: ['peer'], message: `hello ${company}` });
    homes.set(company, h);
  }
  const registry = new CompanyRegistry('synthetic-v1', [...homes].map(([id,h]) => ({
    id, label: `Synthetic ${id}`, home: h.context.home, enabled: true, principals: ['user', 'alpha-user'] })));
  const authenticate = credential => allowed && ['synthetic', 'alpha-only'].includes(credential)
    ? { id: credential === 'alpha-only' ? 'alpha-user' : 'user', staff: credential === 'alpha-only' ? { alpha: 'operator' } : { alpha: 'operator', beta: 'operator' } } : null;
  const write = async ({ harness, staffId }, command) => {
    writes++;
    if (pause) { started?.(); await pause; }
    const text = callTool({ h: harness, staffId }, command.name, command.args);
    try { return JSON.parse(text); } catch { return text; }
  };
  const gateway = new CompanyGateway(registry, homes, authenticate, write, { authorizePane: grant => {
    assert.ok(Object.isFrozen(grant));
    return grants && grant.principal === 'user' && ['alpha','beta'].includes(grant.company)
      && (grant.resource === 'staff-summary' ? grant.target === 'peer'
        : grant.target === `S-${sessions.get(grant.company)}` || grant.target === extraLogTarget);
  } });
  const noGrants = new CompanyGateway(registry, homes, authenticate, write);
  assert.throws(() => noGrants.readPane('synthetic', 'alpha', 'staff/peer'), /denied/);
  assert.throws(() => gateway.readPane('synthetic', 'alpha', 'staff/peer'), /denied/);
  assert.throws(() => gateway.readPane(null, 'alpha', 'conversation/C-1'), /authentication/);
  assert.throws(() => gateway.readPane('synthetic', 'unknown', 'conversation/C-1'), /denied/);
  assert.throws(() => gateway.readPane('alpha-only', 'beta', 'conversation/C-1'), /binding/);
  pass('company authorization is insufficient for staff/logs; unknown identity/company/mapping denied');
  grants = true;
  assert.equal(sessions.get('alpha'), sessions.get('beta'));
  for (const company of homes.keys()) {
    const summary = gateway.readPane('synthetic', company, 'staff/peer').value;
    assert.deepEqual(Object.keys(summary).sort(), ['dm','handle','kind','name','sessions','status']);
    assert.equal(summary.dm, 'C-1');
    const conv = gateway.readPane('synthetic', company, 'conversation/C-1').value;
    assert.equal(conv.messages[0].body, `hello ${company}`);
    assert.equal(gateway.readPane('synthetic', company, `session/S-${sessions.get(company)}/log?tail=400`).value[0].text, `synthetic ${company}\ncontinued`);
  }
  assert.throws(() => gateway.readPane('synthetic', 'alpha', 'staff/operator'), /denied/);
  assert.throws(() => gateway.readPane('synthetic', 'alpha', 'session/S-999/log?tail=400'), /denied/);
  assert.throws(() => gateway.readPane('synthetic', 'alpha', 'session/S-1/log?tail=999'), /Unknown/);
  extraLogTarget = 'S-999';
  assert.throws(() => gateway.readPane('synthetic', 'alpha', 'session/S-999/log?tail=400'), /session/i);
  extraLogTarget = null;
  const logFile = join(homes.get('alpha').context.logsDir, `S-${sessions.get('alpha')}.log`);
  writeFileSync(logFile, Buffer.alloc(2_000_001));
  assert.throws(() => gateway.readPane('synthetic', 'alpha', `session/S-${sessions.get('alpha')}/log?tail=400`), /bound/);
  writeFileSync(logFile, '[2026-12-12T00:00:00.000Z] PROMPT synthetic alpha\ncontinued\n');
  grants = false;
  assert.throws(() => gateway.readPane('synthetic', 'alpha', `session/S-${sessions.get('alpha')}/log?tail=400`), /denied/);
  grants = true;
  pass('minimal summary and bounded local logs; colliding conversation/session IDs remain company-bound');

  let origin, paneReads = true;
  server = createServer(async (req,res) => {
    const handler = createCompanyTransport({ gateway, expectedOrigin: origin, paneReads,
      resolveCredential: () => alphaOnly ? 'alpha-only' : 'synthetic' });
    if (!await handler(req,res)) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  const request = async ({ method, path, body, signal }) => {
    const response = await fetch(origin + path, { method, signal, headers: { origin, 'content-type':'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Error(result.error ?? 'HTTP error');
    return result;
  };
  const ui = company => ({ companyId: company, companyName: `Synthetic ${company}`, destination: { type:'dm', handle:'peer' }, key:'dm:peer' });
  const state = createCompanyMessageState();
  const transport = createCompanyMessageHttpTransport({ state, request });
  assert.equal((await transport.read(ui('beta'),'conversation/C-1')).messages[0].body, 'hello beta');
  paneReads = false;
  await assert.rejects(transport.read(ui('alpha'),'staff/peer'), /Not found/);
  paneReads = true;
  await assert.rejects(transport.read(ui('alpha'),'accounts'), /Unsupported/);
  await assert.rejects(request({method:'GET',path:'/api/companies/alpha/pane/staff/peer?extra=1'}), /query/);
  alphaOnly = true;
  await assert.rejects(transport.read(ui('beta'),'conversation/C-1'));
  alphaOnly = false;
  pass('owned loopback opt-in allowlist, default-off route, query bounds and per-request company denial');

  const opened = await transport.write(ui('alpha'),'conv_open',{members:['peer'],message:'new alpha'});
  assert.match(opened, /^Opened C-\d+/);
  await assert.rejects(transport.write(ui('alpha'),'conv_post',{conversation:'C-999',message:'bad'}), error => error.code === 'TOOL_REJECTED');
  assert.equal(transport.observations()[0].state,'failed');
  pass('acknowledgement joins authorized outcome; raw tool value and known rejection preserved');

  let release;
  pause = new Promise(resolve => { release = resolve; });
  pauseRelease = release;
  const hasStarted = new Promise(resolve => { started = resolve; });
  const submitted = ui('alpha');
  const pending = transport.write(submitted,'conv_post',{conversation:'C-1',message:'pinned alpha'});
  let timer;
  try { await Promise.race([hasStarted,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Write did not start')),3000);})]); }
  finally { clearTimeout(timer); }
  submitted.companyId = 'beta'; submitted.destination.handle = 'mutated';
  await transport.read(ui('beta'),'conversation/C-1');
  const recreated = createCompanyMessageHttpTransport({ state, request });
  await assert.rejects(recreated.write(ui('alpha'),'conv_post',{conversation:'C-1',message:'duplicate'}), error => error.code === 'OUTCOME_UNKNOWN');
  release(); pause = null; started = null; await pending;
  const observation = recreated.observations()[0];
  assert.equal(observation.origin.companyId,'alpha'); assert.equal(observation.origin.destination.handle,'peer');
  assert.equal(observation.serverOrigin.company,'alpha'); assert.equal(observation.command.args.message,'pinned alpha');
  assert.ok(homes.get('alpha').readConversation(1,homes.get('alpha').staff('operator').id).messages.some(m => m.body === 'pinned alpha'));
  assert.ok(!homes.get('beta').readConversation(1,homes.get('beta').staff('operator').id).messages.some(m => m.body === 'pinned alpha'));
  pass('async write pins full UI/server/command origins through switch/ABA and adapter recreation');

  const lostState = createCompanyMessageState();
  const lostRequest = async options => { const response = await request(options); if(options.method === 'POST') throw Error('lost acknowledgement'); return response; };
  const lost = createCompanyMessageHttpTransport({ state:lostState, request:lostRequest });
  const before = writes;
  await assert.rejects(lost.write(ui('beta'),'conv_post',{conversation:'C-1',message:'accepted once'}), error => error.code === 'OUTCOME_UNKNOWN');
  const lostAgain = createCompanyMessageHttpTransport({ state:lostState, request });
  await assert.rejects(lostAgain.write(ui('beta'),'conv_post',{conversation:'C-1',message:'retry'}), error => error.code === 'OUTCOME_UNKNOWN');
  await assert.rejects(lostAgain.reconcile(ui('beta')), /No reconcilable/);
  assert.equal(writes,before+1);
  pass('lost acknowledgement retains command uncertainty; fresh view/adapter cannot resend or invent correlation');

  const reconcileState = createCompanyMessageState(); let hide = true;
  const reconcileTransport = createCompanyMessageHttpTransport({state:reconcileState,request:async options => options.path === '/api/outcomes' && hide ? {outcomes:[]} : request(options)});
  await assert.rejects(reconcileTransport.write(ui('alpha'),'conv_post',{conversation:'C-1',message:'reconcile only'}), error => error.code === 'OUTCOME_UNKNOWN');
  const count = writes; hide = false;
  allowed = false;
  await assert.rejects(reconcileTransport.reconcile(ui('alpha')), error => error.code === 'OUTCOME_UNKNOWN');
  await assert.rejects(transport.read(ui('alpha'),'staff/peer'));
  allowed = true;
  await reconcileTransport.reconcile(ui('alpha'));
  assert.equal(writes,count); assert.equal(reconcileTransport.observations()[0].state,'succeeded');
  pass('reauthorized explicit reconciliation resolves retained server origin without another dispatch');

  const controller = new AbortController();
  const stale = createCompanyMessageTransport({state:createCompanyMessageState(),readResource:async company => {controller.abort(); return {company,value:'stale'};},submitAction:()=>{},readOutcomes:()=>{}});
  await assert.rejects(stale.read(ui('alpha'),'staff/peer',controller.signal), error => error.name === 'AbortError');
  const foreign = createCompanyMessageTransport({state:createCompanyMessageState(),readResource:async()=>({company:'beta',value:'foreign'}),submitAction:()=>{},readOutcomes:()=>{}});
  await assert.rejects(foreign.read(ui('alpha'),'staff/peer'), /mismatch/);
  pass('aborted stale reads and mismatched response company cannot become successful pane reads');
  const serverOrigin = {company:'alpha',companyLabel:'Synthetic alpha',registryRevision:'synthetic-v1',principal:'user',request:'synthetic-request'};
  const wrong = createCompanyMessageTransport({state:createCompanyMessageState(),readResource:()=>{},
    submitAction:async()=>({origin:serverOrigin}),
    readOutcomes:async()=>({outcomes:[{...serverOrigin,principal:'foreign-user',ok:true,value:'Opened C-999'}]})});
  await assert.rejects(wrong.write(ui('alpha'),'conv_open',{members:['peer'],message:'synthetic'}), error=>error.code==='OUTCOME_UNKNOWN');
  assert.equal(wrong.observations()[0].state,'unknown');
  pass('same request under a foreign principal cannot resolve or clear uncertain origin');
  console.log(`Retained synthetic fixture: ${root}`);
} finally {
  pauseRelease?.();
  if(server) await new Promise((resolve,reject) => {server.close(error=>error?reject(error):resolve()); server.closeIdleConnections();});
  for(const h of homes.values()) h.db.raw.close();
}

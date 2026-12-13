// In-process dispatcher + owned loopback HTTP only. No Host/provider/native/child launch.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyApplication } from '../src/company-application.ts';
import type { CompanyApplicationOptions, FixtureLaunch } from '../src/company-application.ts';
import { CompanyContext } from '../src/company.ts';
import { CompanyRegistry } from '../src/company-registry.ts';
import { AdmissionAuthority, accountKey, initialAdmissionState } from '../src/admission.ts';
import type { Policy } from '../src/admission.ts';
import { DisposableAuthorityStore } from '../src/disposable-authority-store.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { callTool } from '../src/tools.ts';

const root = realpathSync.native(mkdtempSync(join(process.cwd(), '..', '.t92-application-')));
let cases = 0;
const retained: { app: CompanyApplication; homes: Map<string, Harness>; store: DisposableAuthorityStore }[] = [];
function fixture(options: { globalCap?: number; shared?: boolean; hold?: number; origin?: string } = {}) {
  const dir = join(root, String(retained.length)); mkdirSync(dir);
  const homes = new Map<string, Harness>(), sessions = new Map<string, number>();
  for (const company of ['alpha', 'beta']) {
    const home = join(dir, company); mkdirSync(home);
    const h = new Harness(new DB(new CompanyContext(home, company)));
    h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', reports_to: 'manager', worker_models: ['gpt-6.1-sol'] });
    const operator = h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
    const account = h.defineAccount({ name: 'fixture', provider: 'codex', kind: 'default' });
    h.setAccountUsage(account.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'gpt-6.1-sol' }],
      windows: [{ label: 'test', key: 'test', used_pct: 20, duration_ms: 3600_000,
        resets_at: new Date(Date.now() + 3600_000).toISOString() }] });
    h.defineProject({ by: operator.id, slug: 'same-project', name: `Project ${company}`, lead: 'operator' });
    const ticket = h.createTicket({ by: operator.id, title: `Ticket ${company}`, project: 'same-project' });
    const worker = h.spawnWorker({ by: operator.id, position: 'worker', ticket_id: ticket });
    const session = h.activeSession(h.staff(worker.worker).id)!;
    assert.equal(session.account_id, account.id); assert.equal(session.runtime, 'codex');
    homes.set(company, h); sessions.set(company, session.id);
  }
  const registry = new CompanyRegistry('synthetic-v1', [...homes].map(([id, h]) => ({
    id, home: h.context.home, label: `Synthetic ${id}`, enabled: true, principals: ['user'],
  })));
  const identities = Object.fromEntries([...homes].map(([id, h]) => [
    accountKey(id, String(h.session(sessions.get(id)!).account_id)), options.shared ? 'shared' : id]));
  const policy: Policy = { globalCap: options.globalCap ?? 2, companyCaps: { alpha: 2, beta: 2 }, identities,
    signIns: Object.fromEntries((options.shared ? ['shared'] : ['alpha', 'beta']).map(id => [id,
      { observedAt: 0, validUntil: 1000, holdUntil: options.hold ?? 0, windows: [20], maxConcurrent: 1 }])) };
  const store = DisposableAuthorityStore.createNew(join(dir, 'authority.sqlite'), registry.revision, initialAdmissionState(policy));
  const authority = new AdmissionAuthority(store), fence = authority.claim(`fixture-owner-${retained.length}`);
  let at = 100, allowed = true;
  const launches: FixtureLaunch[] = [];
  let dispatch: CompanyApplicationOptions['dispatch'] = async launch => { launches.push(launch); return 'running'; };
  let write: CompanyApplicationOptions['write'] = async ({ harness, staffId }, command) => {
    const { name, args } = command as { name: string; args: unknown };
    return callTool({ h: harness, staffId }, name, args);
  };
  const settings: CompanyApplicationOptions = { registry, homes, authority, fence, now: () => at,
    schedulerCredential: 'synthetic-session',
    authenticate: credential => credential === 'synthetic-session' && allowed ? { id: 'user', staff: { alpha: 'operator', beta: 'operator' } } : null,
    resolveCredential: request => request.headers.authorization === 'Fixture synthetic' ? 'synthetic-session' : null,
    expectedOrigin: options.origin ?? 'http://127.0.0.1',
    dispatch: launch => dispatch(launch), write: (binding, command) => write(binding, command) };
  const app = new CompanyApplication(settings);
  const fixture = { app, settings, homes, sessions, store, authority, fence, launches, policy,
    state: () => store.transaction(s => structuredClone(s)), setTime: (value: number) => { at = value; },
    revoke: () => { allowed = false; }, setDispatch: (value: typeof dispatch) => { dispatch = value; },
    setWrite: (value: typeof write) => { write = value; } };
  retained.push(fixture); return fixture;
}
function pass(name: string) { console.log(`PASS ${++cases} ${name}`); }

try {
  {
    const f = fixture();
    const [a, b] = [...f.homes.values()];
    assert.equal(a.project('same-project').id, b.project('same-project').id);
    assert.equal(f.sessions.get('alpha'), f.sessions.get('beta'));
    assert.equal(a.position('worker').id, b.position('worker').id);
    assert.equal(a.session(f.sessions.get('alpha')!).account_id, b.session(f.sessions.get('beta')!).account_id);
    const report = await f.app.tick();
    assert.equal(report.dispatches.length, 2); assert.equal(f.state().reservations.length, 2);
    assert.deepEqual(f.launches.map(l => l.company), ['alpha', 'beta']);
    for (const launch of f.launches) {
      assert.equal(launch.home, f.homes.get(launch.company)!.context.home);
      assert.deepEqual(launch.environment, { HARNESS_HOME: launch.home, HARNESS_COMPANY: launch.company });
      assert.ok(Object.isFrozen(launch) && Object.isFrozen(launch.fence) && Object.isFrozen(launch.environment));
    }
    await f.app.tick(); await f.app.tick();
    assert.equal(f.launches.length, 2); assert.equal(f.state().reservations.length, 2);
    pass('one coordinator consumes two homes with colliding IDs, immutable pins/env and no duplicate ingestion/dispatch');
  }
  {
    const f = fixture({ globalCap: 1 });
    await Promise.all([f.app.tick(), f.app.tick(), f.app.tick()]);
    assert.equal(f.launches.length, 1); assert.equal(f.state().queues.length, 1);
    pass('one aggregate global cap across both company queues and concurrent tick calls');
  }
  {
    const f = fixture({ globalCap: 2, shared: true });
    await f.app.tick(); assert.equal(f.launches.length, 1); assert.equal(f.state().queues.length, 1);
    assert.equal(f.state().reservations[0].signIn, 'shared');
    const held = fixture({ shared: true, hold: 150 });
    await held.app.tick(); assert.equal(held.launches.length, 0); assert.equal(held.state().queues.length, 2);
    held.setTime(151); await held.app.tick(); assert.equal(held.launches.length, 1);
    pass('same canonical sign-in aliases share concurrency and hold state across homes');
  }
  {
    const f = fixture();
    f.authority.policy(f.fence, { ...f.policy, identities: {} });
    await f.app.tick(); assert.equal(f.launches.length, 0);
    assert.equal(f.state().queues.length, 2); assert.equal(f.state().reservations.length, 0);
    pass('unknown canonical mapping denies both queues instead of inferring identity from local IDs');
  }
  {
    for (const throws of [false, true]) {
      const f = fixture({ globalCap: 1 }); let called = 0;
      f.setDispatch(async () => { called++; if (throws) throw Error('uncertain injected dispatch'); return 'uncertain'; });
      const report = await f.app.tick(); assert.equal(report.dispatches[0].status, 'uncertain');
      f.setTime(999); await f.app.tick();
      assert.equal(called, 1); assert.equal(f.state().reservations[0].phase, 'starting');
      assert.equal(f.state().queues.length, 1);
      f.app.close(); await assert.rejects(f.app.tick(), /closed/);
      assert.equal(f.state().reservations[0].phase, 'starting');
    }
    pass('uncertain/throwing dispatch retains starting occupancy across repeats, time and close without proof');
  }
  {
    const f = fixture({ globalCap: 1 });
    let started!: () => void, release!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    f.setDispatch(async launch => { f.launches.push(launch); started(); await waiting; return 'running'; });
    const first = f.app.tick(), repeated = f.app.tick(); assert.equal(first, repeated);
    await began; assert.equal(f.state().reservations[0].phase, 'starting');
    f.app.close(); release(); await first;
    assert.equal(f.launches.length, 1); assert.equal(f.state().reservations[0].phase, 'running');
    pass('pending tick reentry coalesces; close bars new dispatch without cancelling accepted work');
  }
  {
    const f = fixture();
    f.homes.get('alpha')!.db.run('UPDATE sessions SET runtime=NULL WHERE id=?', f.sessions.get('alpha')!);
    const report = await f.app.tick(); assert.equal(report.blocked.length, 1);
    assert.deepEqual(f.launches.map(l => l.company), ['beta']);
    f.setTime(99); await assert.rejects(f.app.tick(), /regressed/);
    const revoked = fixture(); revoked.revoke(); await assert.rejects(revoked.app.tick(), /authentication/);
    assert.equal(revoked.state().reservations.length, 0);
    assert.throws(() => new CompanyApplication({ ...revoked.settings, dispatch: undefined as any }), /dependencies/);
    pass('unbound tuple, regressed clock, revoked scheduler and missing dependency fail closed');
  }
  {
    let app: CompanyApplication | undefined;
    const server = createServer(async (request, response) => {
      if (!await app!.handle(request, response)) { response.writeHead(404); response.end('outside fixture'); }
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, f = fixture({ origin }); app = f.app;
      const get = (path: string, authorization = 'Fixture synthetic') => fetch(origin + path, { headers: { authorization } });
      assert.equal((await get('/api/companies', 'untrusted')).status, 403);
      assert.equal((await get('/api/companies/foreign/tickets')).status, 403);
      const companies = await (await get('/api/companies')).json(); assert.equal(companies.companies.length, 2);
      let started!: () => void, release!: () => void;
      const began = new Promise<void>(resolve => { started = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
      f.setWrite(async ({ harness, staffId }, command) => {
        started(); await waiting; const { name, args } = command as { name: string; args: unknown };
        return callTool({ h: harness, staffId }, name, args);
      });
      const write = fetch(origin + '/api/companies/alpha/actions', { method: 'POST',
        headers: { authorization: 'Fixture synthetic', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ticket_update', args: { ticket: 'T-1', now: 'Origin alpha' } }) });
      await began;
      const switched = await (await get('/api/companies/beta/tickets')).json(); assert.equal(switched.company, 'beta');
      release(); const accepted = await (await write).json(); assert.equal(accepted.origin.company, 'alpha');
      assert.equal(f.homes.get('alpha')!.ticket(1).now, 'Origin alpha'); assert.equal(f.homes.get('beta')!.ticket(1).now, '');
      const outcomes = await (await get('/api/outcomes')).json();
      assert.equal(outcomes.outcomes[0].company, 'alpha'); assert.equal(outcomes.outcomes[0].ok, true);
      const events = await (await get('/api/companies/alpha/events')).json();
      assert.equal(events.company, 'alpha'); assert.equal(events.complete, false);
      assert.equal((await get('/api/companies/beta/events?cursor=' + events.cursor)).status, 400);
      f.revoke(); assert.equal((await get('/api/outcomes')).status, 403);
      assert.equal((await get('/api/companies/alpha/events')).status, 403);
      pass('assembled HTTP auth/routes/events and async write/outcome stay origin-bound across navigation and revocation');
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
  console.log(`PASS ${cases} application groups; synthetic evidence retained ${root}`);
} finally {
  for (const f of retained) { f.app.close(); f.store.close(); for (const h of f.homes.values()) h.db.raw.close(); }
}

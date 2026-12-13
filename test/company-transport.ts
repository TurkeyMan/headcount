import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { createCompanyTransport } from '../src/company-transport.ts';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { callTool } from '../src/tools.ts';

const root = mkdtempSync(join(process.cwd(), '..', '.t111-http-'));
const homes = new Map(['alpha', 'beta'].map(id => {
  const home = join(root, id); mkdirSync(home);
  const h = new Harness(new DB(new CompanyContext(home, id)));
  h.definePosition({ slug: 'owner', title: 'Synthetic owner', can_manage: true });
  h.hire({ handle: 'operator', kind: 'human', position: 'owner' });
  h.hire({ handle: 'worker', kind: 'agent', position: 'owner' });
  h.createTicket({ title: `Synthetic ${id}`, by: h.staff('operator').id });
  h.addItem({ on: 'T-1', by: h.staff('operator').id, kind: 'check', text: 'Synthetic open check' });
  return [id, h];
}));
const registry = new CompanyRegistry('fixture-v1', [...homes].map(([id, h]) => ({
  id, label: `Synthetic ${id}`, home: h.context.home, enabled: true, principals: ['user', 'other'],
})));
let allowed = true, principal = 'user', handle = 'operator', writes = 0;
let pause: Promise<void> | undefined, release: (() => void) | undefined, started: (() => void) | undefined;
const gateway = new CompanyGateway(registry, homes, credential => credential === 'synthetic-session' && allowed
  ? { id: principal, staff: { alpha: handle, beta: handle } } : null,
async ({ harness, staffId }, command) => {
  writes++; started?.(); await pause;
  const { name, args } = command as { name: string; args: unknown };
  return callTool({ h: harness, staffId }, name, args);
});
let transport: ReturnType<typeof createCompanyTransport>;
const server = createServer(async (req, res) => {
  if (!await transport(req, res)) { res.writeHead(404); res.end('fixture fallback'); }
});
const check = (name: string) => console.log(`PASS ${name}`);
try {
  // Only an owned ephemeral loopback listener and disposable homes.
  await new Promise<void>((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  transport = createCompanyTransport({ gateway, expectedOrigin: origin,
    // Synthetic extraction, not a real login scheme. Gateway Authenticate remains authoritative.
    resolveCredential: async req => req.headers.authorization === 'Fixture synthetic' ? 'synthetic-session' : null });
  const request = async (path: string, options: RequestInit = {}) => {
    const response = await fetch(origin + path, { ...options, headers: { authorization: 'Fixture synthetic', ...options.headers } });
    return { status: response.status, data: await response.json() as any, headers: response.headers };
  };
  const action = (company: string, args: unknown, options: RequestInit = {}) => request(`/api/companies/${company}/actions`, {
    ...options, method: 'POST', headers: { 'content-type': 'application/json', ...options.headers },
    body: JSON.stringify({ name: 'ticket_update', args }),
  });
  assert.equal((await request('/api/companies')).data.companies.length, 2);
  const a = await request('/api/companies/alpha/tickets'), b = await request('/api/companies/beta/tickets');
  assert.equal(a.data.value[0].id, b.data.value[0].id);
  assert.equal(a.data.company, 'alpha'); assert.equal(b.data.company, 'beta');
  assert.equal(a.headers.get('cache-control'), 'no-store');
  assert.equal((await request('/api/companies/unknown/tickets')).status, 403);
  assert.equal((await request('/api/companies/alpha/tickets', { headers: { authorization: '', 'x-principal': 'user' } })).status, 403);
  assert.equal((await request('/api/companies/alpha/tickets?principal=user')).status, 400);
  principal = 'unregistered'; assert.equal((await request('/api/companies/alpha/tickets')).status, 403); principal = 'user';
  handle = 'worker'; assert.equal((await request('/api/companies/alpha/tickets')).status, 403); handle = 'operator';
  check('colliding local IDs, explicit company and trusted identity; unknown principal/company and agent mapping denied');

  assert.equal((await action('alpha', { ticket: 'T-1', title: 'bad origin' }, { headers: { origin: 'https://foreign.invalid' } })).status, 403);
  assert.equal((await request('/api/companies/alpha/actions', { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await request('/api/companies/alpha/actions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status, 400);
  assert.equal((await request('/api/companies/alpha/actions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: ' '.repeat(2_000_001) })).status, 413);
  assert.equal(writes, 0);
  check('cross-origin, JSON and byte bounds reject before execution');

  const initial = await request('/api/companies/alpha/events?limit=1');
  assert.equal(initial.data.complete, false); assert.equal(initial.data.resyncRequired, true); assert.equal(initial.data.events.length, 1);
  assert.equal((await request(`/api/companies/beta/events?cursor=${initial.data.cursor}`)).status, 400);
  for (const query of ['limit=0', 'limit=101', 'limit=1&limit=2', 'cursor=bad', 'after=1'])
    assert.equal((await request(`/api/companies/alpha/events?${query}`)).status, 400);
  const headA = (await request('/api/companies/alpha/events')).data;
  const headB = (await request('/api/companies/beta/events')).data;
  assert.equal((await request(`/api/companies/alpha/events?cursor=${headA.cursor}`)).data.events.length, 0);
  check('bounded event polling, company cursor binding and malformed cursor/limit denial');

  const ready = new Promise<void>(r => { started = r; }); pause = new Promise<void>(r => { release = r; });
  const pending = action('alpha', { ticket: 'T-1', title: 'Captured Alpha' }); await ready;
  const switched = await request('/api/companies/beta/tickets'); assert.equal(switched.data.company, 'beta');
  release!(); const completed = await pending; pause = undefined; started = undefined;
  assert.equal(completed.status, 200); assert.equal(completed.data.origin.company, 'alpha');
  assert.equal(homes.get('alpha')!.ticket(1).title, 'Captured Alpha'); assert.equal(homes.get('beta')!.ticket(1).title, 'Synthetic beta');
  const outcomes = (await request('/api/outcomes')).data.outcomes;
  assert.equal(outcomes[0].companyLabel, 'Synthetic alpha'); assert.equal(outcomes[0].principal, 'user'); assert.equal(outcomes[0].ok, true);
  await action('alpha', { ticket: 'T-1', title: 'Still Alpha', company: 'beta', principal: 'other', staffId: 999 });
  assert.equal(homes.get('alpha')!.ticket(1).title, 'Still Alpha');
  assert.equal(homes.get('beta')!.ticket(1).title, 'Synthetic beta');
  // Late Alpha response is explicitly origin-labelled; a Beta view must discard it.
  const late = (await request(`/api/companies/alpha/events?cursor=${headA.cursor}`)).data;
  assert.ok(late.events.length); assert.equal(late.company, 'alpha');
  assert.equal(late.company === switched.data.company, false);
  assert.equal((await request(`/api/companies/beta/events?cursor=${headB.cursor}`)).data.events.length, 0);
  check('switch during write preserves captured company and independently discoverable origin outcome; stale events labelled');

  await action('alpha', { ticket: 'T-1', status: 'done' });
  const denied = (await request('/api/outcomes')).data.outcomes.at(-1);
  assert.equal(denied.ok, false); assert.match(denied.error, /open|check|item/i);
  assert.notEqual(homes.get('alpha')!.ticket(1).status, 'done');
  principal = 'other'; assert.equal((await request('/api/outcomes')).data.outcomes.length, 0); principal = 'user';
  allowed = false;
  for (const path of ['/api/companies/alpha/tickets', `/api/companies/alpha/events?cursor=${headA.cursor}`, '/api/outcomes'])
    assert.equal((await request(path)).status, 403);
  const before = writes; assert.equal((await action('alpha', { ticket: 'T-1', title: 'Revoked' })).status, 403); assert.equal(writes, before);
  allowed = true;
  check('tool-layer denials retained in outcomes; principal isolation and revocation on reads/events/writes/outcomes');

  const priorOutcomes = (await request('/api/outcomes')).data.outcomes.length;
  const accepted = new Promise<void>(r => { started = r; }); pause = new Promise<void>(r => { release = r; });
  const abort = new AbortController();
  const disconnected = action('alpha', { ticket: 'T-1', title: 'After disconnect' }, { signal: abort.signal });
  const rejected = assert.rejects(disconnected, /abort/i);
  await accepted; abort.abort(); await rejected;
  allowed = false;
  assert.equal((await request('/api/outcomes')).status, 403);
  // Completion is observed via the authoritative outcome, never by replaying POST.
  const count = writes; release!(); pause = undefined; started = undefined;
  // An already accepted write remains bound even if access is revoked in flight.
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await request('/api/outcomes')).status, 403);
  allowed = true;
  let found = false;
  for (let i = 0; i < 50 && !found; i++) {
    const recovered = (await request('/api/outcomes')).data.outcomes;
    found = recovered.length === priorOutcomes + 1 && recovered.at(-1).ok && recovered.at(-1).company === 'alpha';
    if (!found) await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(found, true); assert.equal(writes, count); assert.equal(homes.get('alpha')!.ticket(1).title, 'After disconnect');
  check('disconnect leaves caller uncertain while accepted write finishes once; outcome recovery without replay');

  for (let i = 0; i < 105; i++) homes.get('alpha')!.updateTicket(1, homes.get('alpha')!.staff('operator').id, { title: `Window ${i}` });
  const gap = (await request(`/api/companies/alpha/events?cursor=${headA.cursor}`)).data;
  assert.equal(gap.resyncRequired, true); assert.equal(gap.events.length, 100); assert.equal(gap.complete, false);
  const fallback = await fetch(origin + '/single-home'); assert.equal(await fallback.text(), 'fixture fallback');
  check('expired event window explicitly requires resync; unrelated single-home mount remains available');
  console.log(`Disposable homes retained: ${root}`);
} finally {
  release?.();
  server.closeAllConnections();
  await new Promise<void>(r => server.close(() => r()));
  for (const h of homes.values()) h.db.raw.close();
}

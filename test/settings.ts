// Model-free HTTP checks. No agent host starts and no provider is contacted.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';

process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), 'harness-settings-'));
process.env.HARNESS_MODEL = 'secret-sentinel-model';
process.env.HARNESS_CODEX_BIN = 'secret-sentinel-binary';
process.env.HARNESS_CODEX_NETWORK = 'secret-sentinel-network';
process.env.ANTHROPIC_API_KEY = 'secret-sentinel-key';
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { startWeb } = await import('../src/web.ts');
const { fixtureSession, seedFixtureLogin } = await import('./fixtures/auth-client.ts');
const { HOST_DEFAULTS, settingsView } = await import('../src/settings.ts');
const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'tester', kind: 'human', position: 'principal' });
const before = () => JSON.stringify(h.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
  .map(t => [t.name, h.db.all(`SELECT * FROM "${t.name.replaceAll('"', '""')}"`)]));
const original = before();
const defaults = new Host(h).settings();
assert.deepEqual(defaults.values, HOST_DEFAULTS);
assert.match(defaults.sources.maxConcurrent, /default/);
const host = new Host(h, { maxConcurrent: 7, pollMs: 8765, nudgeIdleMs: 450000 });
const snapshot = host.settings();
assert.equal(snapshot.values.maxConcurrent, 7);
assert.equal(snapshot.values.pollMs, 8765);
assert.equal(snapshot.values.nudgeIdleMs, 450000);
assert.match(snapshot.sources.maxConcurrent, /HostOptions.maxConcurrent/);
snapshot.values.maxConcurrent = 99;
snapshot.sources.maxConcurrent = 'changed by caller';
assert.equal(host.settings().values.maxConcurrent, 7);
assert.match(host.settings().sources.maxConcurrent, /constructor argument/);
assert.equal(host.settings().environment.HARNESS_MODEL, 'Set (value withheld)');
assert.equal(host.settings().environment.HARNESS_CODEX_NETWORK, 'Set (value withheld)');
assert.ok(!JSON.stringify(host.settings()).includes('secret-sentinel'));
console.log('ok - constructor defaults, nondefault options, provenance, defensive snapshot, environment redaction');

const listen = (hostSettings?: () => ReturnType<typeof host.settings>) => new Promise<ReturnType<typeof startWeb>>(ok => {
  const web = startWeb(h, { me: 'tester', port: 0, hostSettings, onListening: () => ok(web) });
});
const observed = await listen(() => host.settings());
const separate = await listen();
const credentials = await seedFixtureLogin(join(h.context.home, 'auth.db'), [{ company_id: h.context.id, staff_id: h.staff('tester').id }]);
try {
  // Even a fresh heartbeat does not establish a separate daemon's settings.
  const heartbeat = JSON.stringify({ at: new Date().toISOString(), pid: 123, running: 3, maxConcurrent: 999, secret: 'secret-sentinel-heartbeat' });
  writeFileSync(join(process.env.HARNESS_HOME!, 'host.alive'), heartbeat);
  const get = async (base: string) => { const r = await fetch(base + '/api/settings', { headers: { cookie: await fixtureSession(base, credentials) } }); assert.equal(r.status, 200); return r.json(); };
  const live = await get(observed.url), unknown = await get(separate.url);
  const row = (d: any, key: string) => d.rows.find((r: any) => r.key === key);
  assert.equal(row(live, 'maxConcurrent').observed, 7);
  assert.equal(row(live, 'maxConcurrent').default, 4);
  assert.match(row(live, 'maxConcurrent').source, /constructor argument/);
  assert.equal(row(unknown, 'maxConcurrent').observed, null);
  assert.equal(row(unknown, 'HARNESS_MODEL').observed, null);
  assert.equal(row(unknown, 'HARNESS_CODEX_NETWORK').observed, null);
  assert.equal(unknown.host_observed_at, null);
  assert.equal(unknown.home, process.env.HARNESS_HOME);
  assert.equal(row(unknown, 'webPort').observed, separate.port);
  assert.ok(separate.port > 0, 'observe the actual bound port, not the requested ephemeral port 0');
  assert.ok(live.host_observed_at);
  assert.equal(row(live, 'lifetimeTurnCap').default, 'None');
  assert.equal(row(live, 'usageHistoryLimit').default, 100);
  assert.ok(live.read_only);
  assert.equal(new Set(live.rows.map((r: any) => r.key)).size, live.rows.length);
  assert.ok(live.rows.every((r: any) => r.reference && r.source && r.scope && r.applies));
  assert.ok(!JSON.stringify([live, unknown]).includes('secret-sentinel'));
  assert.equal(before(), original, 'GET must not change any persisted table, including events');
  assert.equal(readFileSync(join(process.env.HARNESS_HOME!, 'host.alive'), 'utf8'), heartbeat);
  const rejected = await fetch(observed.url + '/api/settings', { method: 'POST',
    headers: { 'content-type': 'application/json', origin: observed.url, cookie: await fixtureSession(observed.url, credentials) }, body: '{"maxConcurrent":99}' });
  assert.equal(rejected.status, 404);
  assert.equal(before(), original);
  console.log('ok - HTTP observed/unknown separation, heartbeat ignored, no secrets, no DB/file writes, no mutation route');
  const html = await (await fetch(separate.url + '/', { headers: { cookie: await fixtureSession(separate.url, credentials) } })).text();
  const view = html.slice(html.indexOf('async function viewSettings('), html.indexOf('// ── transcript pane'));
  new Script(view);
  assert.match(html, /viewSettings\(epoch, sequence\)/);
  let reply!: (value: unknown) => void;
  let paints = 0;
  const context = { contextEpoch: 1, routeEpoch: 1, injectedContext: {} as object | null,
    api: () => new Promise(resolve => { reply = resolve; }),
    el: () => ({ append() {} }), main: { replaceChildren() { paints++; } } };
  const render = new Script(view + '\nviewSettings').runInNewContext(context) as () => Promise<void>;
  const payload = { notice: 'Read only', home: 'fixture', web_identity: '@tester', rows: [] };
  for (const change of ['route', 'company', 'invalidated']) {
    context.injectedContext = {};
    const pending = render();
    if (change === 'route') context.routeEpoch++;
    if (change === 'company') context.contextEpoch++;
    if (change === 'invalidated') context.injectedContext = null;
    reply(payload); await pending;
    assert.equal(paints, 0, `late Settings response painted after ${change}`);
  }
  context.injectedContext = {};
  const current = render(); reply(payload); await current;
  assert.equal(paints, 1, 'current Settings route must render');
  const fixture = settingsView({ home: h.context.home, port: 48170, portSource: 'fixture', me: 'tester' });
  assert.deepEqual(fixture.rows.filter(r => Object.hasOwn(HOST_DEFAULTS, r.key)).map(r => r.key), Object.keys(HOST_DEFAULTS));
  assert.equal(row(fixture, 'batchMs').default, 5 * 60_000);
  assert.equal(row(live, 'batchMs').observed, 5 * 60_000);
  const otherHome = settingsView({ home: h.context.home + '-other', host: host.settings(), port: 48170, portSource: 'fixture', me: 'tester' });
  assert.equal(row(otherHome, 'maxConcurrent').observed, null);
  assert.equal(otherHome.host_observed_at, null);
  console.log('ok - Settings renders current route, rejects late route/company/invalidation and mismatched-home observations');
  console.log(`all Settings checks passed; ${live.rows.length} inventory rows`);
} finally { observed.close(); separate.close(); h.db.raw.close(); }

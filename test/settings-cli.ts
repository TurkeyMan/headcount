// Exercise the actual consuming CLI flag parser and serve/web snapshot wiring.
// Disable Host.start before importing CLI: no scheduler, agents, or quota probes.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get, Server } from 'node:http';
import { fixtureSession, seedFixtureLogin } from './fixtures/auth-client.ts';
const scenario = process.argv[2] ?? 'override';
assert.ok(['override', 'default', 'web'].includes(scenario));
process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), 'harness-settings-cli-'));
// This disposable CLI test must never inherit the production landing/follower entry.
for (const key of ['HARNESS_LAND_SOURCE', 'HARNESS_FOLLOW_GITHUB', 'HARNESS_LAND_SYNC_GITHUB', 'HARNESS_GITHUB_CI_WORKFLOW_BLOB']) delete process.env[key];
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'tester', kind: 'human', position: 'principal' });
h.setStartupGuidance(h.staff('tester').id, { company: { name: 'Fixture company', text: '' } });   // serve requires the startup guidance record
// ...but not T-218's ownership registration: serve below must start with no company row (T-231 registers the live DB later)
assert.equal(h.db.get("SELECT 1 x FROM sqlite_master WHERE name='company'") && h.db.get('SELECT 1 x FROM company'), undefined);
const path = join(h.context.home, 'auth.db');
const credentials = await seedFixtureLogin(path, [{ company_id: h.context.id, staff_id: h.staff('tester').id }]);
process.env.HARNESS_AUTH_DB = path;
h.db.raw.close();
Host.prototype.start = function () {};
// Capture the owned CLI listener's assigned address after it binds. The invalid
// environment port makes the override scenario prove --port takes precedence.
process.env.PORT = scenario === 'override' ? '-1' : '0';
process.argv = [process.execPath, 'cli.ts', scenario === 'web' ? 'web' : 'serve', '--as', 'tester',
  ...(scenario === 'override' ? ['--max', '9', '--port', '0'] : [])];
const listen = Server.prototype.listen;
const bound = new Promise<Server>((resolve, reject) => {
  Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    Server.prototype.listen = listen;
    this.once('listening', () => resolve(this));
    this.once('error', reject);
    return Reflect.apply(listen, this, args);
  } as typeof listen;
});
try {
  await import('../src/cli.ts');
  const address = (await bound).address();
  assert.ok(address && typeof address !== 'string' && address.port > 0);
  const { port } = address;
  const url = `http://127.0.0.1:${port}`;
  const read = (cookie?: string) => new Promise<{ status: number; body: string }>((ok, bad) => {
    const req = get(url + '/api/settings', { agent: false, headers: cookie ? { cookie } : {} }, res => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('error', bad); res.on('end', () => ok({ status: res.statusCode!, body }));
    });
    req.on('error', bad);
  });
  const response = await read();
  assert.equal(response.status, 401);
  const r = await read(await fixtureSession(url, credentials));
  assert.equal(r.status, 200);
  const d = JSON.parse(r.body);
  const row = (key: string) => d.rows.find((r: any) => r.key === key);
  assert.equal(row('webPort').observed, port);
  assert.equal(row('webPort').source, scenario === 'override' ? 'CLI --port' : 'PORT environment');
  assert.equal(row('maxConcurrent').observed, scenario === 'web' ? null : scenario === 'override' ? 9 : 4);
  if (scenario !== 'web') assert.match(row('maxConcurrent').source, scenario === 'override' ? /CLI --max/ : /constructor default/);
  console.log(`ok - actual CLI ${scenario} flags and provenance (Host.start disabled)`);
  process.emit('SIGINT');
} catch (e) { console.error(e); process.exit(1); }

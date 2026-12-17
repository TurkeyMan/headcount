// Disposable real HTTP fixture. No Host.start(), provider calls or live data.
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { Host } from '../../src/host.ts';
import { startWeb } from './web-authenticated.ts';
const root = process.env.HARNESS_HOME!;
if (!root || !process.env.SETTINGS_BROWSER_FIXTURE) throw Error('Disposable fixture root required');
const servers: ReturnType<typeof startWeb>[] = [], dbs: DB[] = [];
const urls: Record<string, string> = {};
for (const mode of ['unknown', 'observed']) {
  const db = new DB(new CompanyContext(join(root, mode))); dbs.push(db);
  const h = new Harness(db);
  h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
  h.hire({ handle: 'tester', name: 'Settings fixture', kind: 'human', position: 'principal' });
  const host = mode === 'observed' ? new Host(h, { maxConcurrent: 7, nudgeIdleMs: 450000, codexSandbox: 'confined', sharedWorkdirs: [] }) : undefined;
  const web = await new Promise<ReturnType<typeof startWeb>>(ok => {
    const web = startWeb(h, { me: 'tester', port: 0, hostSettings: host ? () => host.settings() : undefined, onListening: () => ok(web) });
  });
  servers.push(web); urls[mode] = web.url;
}
process.stdout.write(JSON.stringify({ ready: true, urls }) + '\n');
let closing = false;
async function close() {
  if (closing) return; closing = true;
  await Promise.all(servers.map(s => s.close()));
  for (const db of dbs) db.raw.close();
  process.stdout.write(JSON.stringify({ closed: true }) + '\n');
  process.exit(0);
}
createInterface({ input: process.stdin }).on('line', () => { void close(); });
process.on('SIGTERM', () => { void close(); });

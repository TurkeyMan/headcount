import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';

const root = mkdtempSync(join(process.cwd(), '..', '.t92-gateway-'));
const homes = new Map(['alpha', 'beta'].map(id => {
  const home = join(root, id); mkdirSync(home);
  const h = new Harness(new DB(new CompanyContext(home, id)));
  h.definePosition({ slug: 'owner', title: 'Synthetic owner', can_manage: true });
  h.hire({ handle: 'operator', kind: 'human', position: 'owner' });
  h.createTicket({ title: `Synthetic ${id}`, by: h.staff('operator').id });
  return [id, h];
}));
const registry = new CompanyRegistry('fixture-v1', [...homes].map(([id, h]) => ({
  id, label: `Synthetic ${id}`, home: h.context.home, enabled: true, principals: ['fixture-user'],
})));
let allowed = true, mapping = 'fixture-user', release!: () => void, writes = 0;
// Synthetic credential adapter is deliberately explicit; there is no production fallback.
const gateway = new CompanyGateway(registry, homes, credential => credential === 'fixture-credential' && allowed
  ? { id: mapping, staff: { alpha: 'operator', beta: 'operator' } } : null,
async ({ harness, staffId }, command) => {
  writes++;
  await new Promise<void>(r => { release = r; });
  const { ticket, title } = command as { ticket: number; title: string };
  harness.updateTicket(ticket, staffId, { title });
  return { ticket, title };
});
try {
  assert.equal(gateway.companies('fixture-credential').length, 2);
  assert.throws(() => gateway.read(null, 'alpha', 'tickets'), /authentication/);
  assert.throws(() => gateway.read('fixture-credential', 'unknown', 'tickets'), /denied/);
  assert.equal((gateway.read('fixture-credential', 'alpha', 'tickets').value[0] as { id: number }).id,
    (gateway.read('fixture-credential', 'beta', 'tickets').value[0] as { id: number }).id, 'local IDs intentionally collide');
  const subscriptionA = gateway.subscribe('fixture-credential', 'alpha');
  const subscriptionB = gateway.subscribe('fixture-credential', 'beta');
  subscriptionA.poll(); subscriptionB.poll();
  const command = { ticket: 1, title: 'Origin Alpha completion' };
  const action = gateway.action('fixture-credential', 'alpha', command);
  command.title = 'mutated after confirmation';
  const executing = action.execute();
  gateway.read('fixture-credential', 'beta', 'tickets'); // emulate switch while write is accepted
  release(); await executing; await action.execute();
  assert.equal(writes, 1, 'confirmed action cannot execute twice');
  assert.equal(homes.get('alpha')!.ticket(1).title, 'Origin Alpha completion');
  assert.equal(homes.get('beta')!.ticket(1).title, 'Synthetic beta');
  const outcome = gateway.outcomes('fixture-credential')[0];
  assert.equal(outcome.company, 'alpha'); assert.equal(outcome.companyLabel, 'Synthetic alpha'); assert.equal(outcome.ok, true);
  assert.ok(subscriptionA.poll().events.length); assert.equal(subscriptionB.poll().events.length, 0);
  allowed = false;
  assert.throws(() => subscriptionA.poll(), /authentication/);
  assert.throws(() => gateway.outcomes('fixture-credential'), /authentication/);
  assert.throws(() => gateway.action('fixture-credential', 'beta', command), /authentication/);
  allowed = true; mapping = 'unauthorized-user';
  assert.throws(() => gateway.read('fixture-credential', 'alpha', 'tickets'), /denied/);
  assert.equal(gateway.outcomes('fixture-credential').length, 0);
  subscriptionA.close(); assert.throws(() => subscriptionA.poll(), /closed/);
  console.log('PASS same local IDs, server principal checks per read/write/event, reauthorization, pinned origin and origin-labeled outcome after switch');
  console.log(`Disposable homes retained: ${root}`);
} finally { for (const h of homes.values()) h.db.raw.close(); }

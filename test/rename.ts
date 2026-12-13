// Disposable-only T-83 integration checks. --serve retains the fixture for manual browser checks.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-rename-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('../src/web.ts');
let h = new Harness();
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
// Spawning needs a confirmed account/model pair; record-only, nothing runs without a host.
const account = h.account('codex');
h.setAccountUsage(account.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'gpt-6.1-sol' }],
  windows: [{ key: 'primary', label: '5-hour', duration_ms: 18_000_000, used_pct: 25, resets_at: new Date(Date.now() + 3600_000).toISOString() }] });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager', worker_models: ['gpt-6.1-sol'] });
h.hire({ handle: 'tester', name: 'Tester', kind: 'human', position: 'manager' });
h.hire({ handle: 'manager', kind: 'agent', position: 'manager' });
h.hire({ handle: 'viewer', name: 'Read only viewer', kind: 'agent' });
const by = h.staff('tester').id;
const ticket = h.createTicket({ by, title: 'A deliberately long legacy worker ticket title', label: 'rename test' });
const spawn = () => h.spawnWorker({ by, position: 'coder', ticket_id: ticket });
spawn(); spawn();
const worker = h.staff(`coder-t${ticket}`), respawn = h.staff(`coder-t${ticket}-2`);
assert.match(respawn.name, /\(#2\)$/);
assert.equal(respawn.name_custom, 0);
const conv = h.openConversation({ by, members: [worker.handle], message: `History mentions @${worker.handle}` });
const before = () => ({
  staff: h.db.all('SELECT id,handle,status,manager_id FROM staff'),
  seats: h.db.all('SELECT * FROM seats'), sessions: h.db.all('SELECT * FROM sessions'),
  members: h.db.all('SELECT * FROM conversation_members'), messages: h.db.all('SELECT * FROM messages'),
});
const stable = before();
const set = (name?: string) => callTool({ h, staffId: by }, 'staff_set', { handle: worker.handle, ...(name === undefined ? {} : { name }) });
assert.throws(() => callTool({ h, staffId: worker.id }, 'staff_set', { handle: worker.handle, name: 'Denied' }), /management/);
assert.equal(h.staff(worker.id).name_custom, 0);
set(); assert.equal(h.staff(worker.id).name_custom, 0, 'omitted name does not mark it custom');
for (const name of ['', '  ', '\t', 'line\nbreak', 'nul\0', 'delete\x7f', 'control\u0085', 'x'.repeat(121)]) {
  assert.throws(() => set(name), /Name must/);
  assert.equal(h.staff(worker.id).name, worker.name);
}
set('  Renée <Research & QA>  ');
assert.equal(h.staff(worker.id).name, 'Renée <Research & QA>');
assert.equal(h.staff(worker.id).name_custom, 1);
set('x'.repeat(120));
const custom = `Coder · T-${ticket} My chosen label (#2)`;
set(custom);
set(); assert.equal(h.staff(worker.id).name, custom);
assert.deepEqual(before(), stable, 'rename keeps identity, lifecycle, seats, sessions and conversation history');
h.retire(respawn.id);
const retired = before();
callTool({ h, staffId: by }, 'staff_set', { handle: respawn.handle, name: 'Retired researcher' });
assert.deepEqual(before(), retired, 'renaming a retired worker cannot revive or reseat it');
assert.equal(h.conversation(conv).id, conv);
h.db.raw.close();
h = new Harness();
assert.equal(h.staff(worker.id).name, custom, 'explicit name persists across reopening');
assert.equal(h.staff(worker.id).name_custom, 1);

// Simulate pre-T-83 schema and show migration is additive and idempotent, without inferring prior intent.
const legacyFile = join(dir, 'legacy.db');
let legacy = new DB(legacyFile);
legacy.run("INSERT INTO staff(handle,name,kind,created_at) VALUES ('old','Coder · T-1 old custom or generated','agent','2026-01-01')");
legacy.raw.exec('ALTER TABLE staff DROP COLUMN name_custom'); legacy.raw.close();
for (let i = 0; i < 2; i++) {
  legacy = new DB(legacyFile);
  assert.equal(legacy.get('SELECT name_custom FROM staff').name_custom, 0);
  assert.equal(legacy.get('SELECT name FROM staff').name, 'Coder · T-1 old custom or generated');
  legacy.raw.close();
}
// Exercise the real human HTTP mutation and legacy/custom projections.
h.db.run('UPDATE staff SET name=? WHERE id=?', `Coder · T-${ticket} A legacy full title (#2)`, respawn.id);
// An ephemeral port keeps the suite safe beside a running harness; --serve keeps the browser kit's fixed port.
const serve = process.argv.includes('--serve');
let listening!: () => void;
const ready = new Promise<void>(ok => { listening = ok; });
const server = startWeb(h, { me: 'tester', port: serve ? 18883 : 0, onListening: () => listening() });
await ready;
try {
  const state = await (await fetch(server.url + '/api/state')).json();
  assert.equal(state.staff.find((s: any) => s.handle === worker.handle).display, custom);
  assert.equal(state.staff.find((s: any) => s.handle === worker.handle).name_custom, true, 'the team row receives the flag so it keeps custom names literal');
  // name_custom stays set when storage changes; reset solely to seed a legacy fixture.
  h.db.run('UPDATE staff SET name_custom=0 WHERE id=?', respawn.id);
  const state2 = await (await fetch(server.url + '/api/state')).json();
  assert.equal(state2.staff.find((s: any) => s.handle === respawn.handle).display, `Coder · T-${ticket} rename test (#2)`);
  const response = await fetch(server.url + '/api/tool/staff_set', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: worker.handle, name: '  Browser researcher  ' }) });
  assert.equal(response.status, 200);
  assert.equal(h.staff(worker.id).name, 'Browser researcher');
  const invalid = await fetch(server.url + '/api/tool/staff_set', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: worker.handle, name: '   ' }) });
  assert.equal(invalid.status, 400);
  console.log('PASS T-83: validation, authorization, stable identity/history/lifecycle, persistence, generated/custom projections, respawn suffix, legacy migration twice and HTTP mutation');
  if (serve) {
    console.log(`Disposable browser fixture: ${server.url} · ${dir}`);
    // Deliberate non-manager API identity to exercise the UI's authorization-error path.
    // Production web CLI continues to require a human; this is only a disposable test fixture.
    startWeb(h, { me: 'viewer', port: 18884 });
    console.log('Permission-denial fixture: http://127.0.0.1:18884 (non-manager agent identity)');
    await new Promise(() => {});
  }
} finally {
  await server.close(); h.db.raw.close(); rmSync(dir, { recursive: true, force: true });
}

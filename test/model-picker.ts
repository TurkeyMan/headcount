// Model-free fixture and HTTP verification. --serve keeps a disposable browser fixture running.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'harness-picker-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { modelOptions } = await import('../src/model-options.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const { startWeb: startSignedOutWeb } = await import('../src/web.ts');
const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'human', name: 'Isolated browser fixture', kind: 'human', position: 'principal' });
for (const name of ['swap', 'handover', 'unknown', 'no-session', 'observer', 'stale', 'unavailable']) h.hire({ handle: name, name: 'Fixture ' + name, kind: 'agent' });
const at = Date.now(), iso = (days = 0) => new Date(at - days * 86400_000).toISOString();
for (const [name, provider, ids] of [['claude', 'claude', ['claude-opus-5-5', 'claude-sonnet-5-5']],
  ['codex', 'codex', ['gpt-6-sol', 'gpt-6.1-terra']], ['codex-alt', 'codex', ['gpt-6-sol']]] as const) {
  h.defineAccount({ name, provider, kind: 'default' });
  h.db.run('UPDATE accounts SET usage_json=? WHERE name=?', JSON.stringify({ ok: true, models: ids.map(id => ({ id })), windows: [] }), name);
}
const sid = (name: string) => h.db.insert('INSERT INTO sessions(staff_id,status,sdk_session_id,runtime,account_id,model,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
  h.staff(name).id, 'idle', 'fixture-native-' + name, 'claude', h.account('claude').id, name === 'unknown' ? null : 'claude-opus-5-5', iso(), iso());
const swap = sid('swap'), handover = sid('handover'); sid('unknown'); sid('stale'); sid('unavailable');
function ledger(model: string, runtime: string, days: number) {
  h.db.run('INSERT INTO ledger(session_id,staff_id,runtime,model,at) VALUES (?,?,?,?,?)', swap, h.staff('swap').id, runtime, model, iso(days));
}
ledger('gpt-6-sol', 'codex', 0); ledger('gpt-6-sol', 'codex', 1); ledger('claude-opus-5-5', 'claude', 7);
ledger('gpt-6.1-terra', 'codex', 8); ledger('retired-unlisted-model', 'codex', 0); ledger('gpt-6.1-terra', 'codex', -1);
const data = modelOptions(h, at);
assert.equal(data.models.length, 4);
assert.equal(data.models[0].id, 'gpt-6-sol'); assert.equal(data.models[0].uses, 2);
assert.deepEqual(data.models[0].accounts, ['codex', 'codex-alt']);
assert.equal(data.models.find(m => m.id === 'claude-opus-5-5')?.uses, 1);
assert.equal(data.models.find(m => m.id === 'gpt-6.1-terra')?.uses, 0);
const inline = readFileSync(process.argv.find(arg => arg.startsWith('--html='))?.slice(7) || new URL('../src/web/index.html', import.meta.url), 'utf8').match(/<script(?: type="module")?>([\s\S]*?)<\/script>/);
assert.ok(inline, 'Expected inline classic or module application script');
new Function(inline[1].replace(/^import .*;\r?$/gm, '')); // Full module syntax checked separately.
if (process.argv.includes('--empty')) h.db.run('UPDATE accounts SET usage_json=NULL');
const port = Number(process.argv.find(a => a.startsWith('--port='))?.split('=')[1] || (process.argv.includes('--serve') ? 18094 : 0));
const server = await new Promise<ReturnType<typeof startWeb>>(ready => {
  const onListening = () => ready(app);
  const app = process.argv.includes('--serve') && process.argv.includes('--observer')
    ? startSignedOutWeb(h, { me: 'human', port, authDb: join(home, 'signed-out.db'), publicOrigin: '', onListening })
    : startWeb(h, { me: 'human', port, onListening });
});
if (process.argv.includes('--serve')) {
  console.log(`Fixture only, no host/provider calls: ${server.url}/#/team/swap/chat; HARNESS_HOME=${home}`);
  const close = () => { server.close(); h.db.raw.close(); rmSync(home, { recursive: true, force: true }); process.exit(); };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, close);
  if (process.argv.includes('--controlled')) {
    process.stdin.setEncoding('utf8');
    let buffered = '';
    process.stdin.on('data', data => {
      buffered += String(data);
      for (;;) {
        const end = buffered.indexOf('\n'); if (end < 0) break;
        const command = buffered.slice(0, end).trim(); buffered = buffered.slice(end + 1);
        if (command === 'close') close();
        // Fixture-only lifecycle/catalogue changes, never an agent Host/provider.
        if (command === 'end-stale') h.db.run("UPDATE sessions SET status='done' WHERE staff_id=?", h.staff('stale').id);
        if (command === 'drop-alt') h.db.run('UPDATE accounts SET usage_json=NULL WHERE name=?', 'codex-alt');
        console.log('CONTROL ' + command);
      }
    });
  }
} else {
  const post = async (name: string, args: object) => (await fetch(`${server.url}/api/tool/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) })).json() as Promise<any>;
  try {
    assert.equal((await (await fetch(server.url + '/api/model-options')).json()).models.length, 4);
    let r = await post('session_switch', { session: swap, model: 'gpt-6-sol', account: 'codex' });
    assert.equal(r.ok, true); assert.equal(h.switchState(h.session(swap)).pending?.model, 'gpt-6-sol');
    assert.equal(h.session(swap).model, 'claude-opus-5-5'); // queued, not applied
    const reopened = await (await fetch(server.url + '/api/staff/swap')).json();
    assert.equal(reopened.sessions.find((s: any) => s.id === reopened.active.session).switching.pending.model, 'gpt-6-sol');
    r = await post('session_handover', { session: handover, model: 'gpt-6-sol', account: 'codex' });
    assert.equal(r.ok, true); assert.equal(h.switchState(h.session(handover)).handover?.model, 'gpt-6-sol');
    const reopenedHandover = await (await fetch(server.url + '/api/staff/handover')).json();
    assert.equal(reopenedHandover.sessions.find((s: any) => s.id === reopenedHandover.active.session).switching.handover.model, 'gpt-6-sol');
    const before = h.session(swap).switch_json;
    r = await post('session_switch', { session: swap, model: 'gpt-6-sol', account: 'deleted-account' });
    assert.equal(r.ok, false); assert.equal(h.session(swap).switch_json, before);
    h.db.run("UPDATE sessions SET status='done' WHERE id=?", swap);
    assert.equal((await post('session_switch', { session: swap, model: 'gpt-6-sol', account: 'codex' })).ok, false);
    h.db.run('UPDATE accounts SET usage_json=NULL'); assert.equal(modelOptions(h).models.length, 0);
    console.log('PASS catalogue dedup/ranking/week boundary/old/future/unlisted/empty, inline JS parse, HTTP actions/queued state/account error/closed session.');
  } finally { await server.close(); h.db.raw.close(); rmSync(home, { recursive: true, force: true }); }
}

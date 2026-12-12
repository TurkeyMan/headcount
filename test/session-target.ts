// T-94/T-7 compatibility regression: no host or provider calls, disposable DB only.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'harness-target-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'human', kind: 'human', position: 'principal' });
h.hire({ handle: 'agent', kind: 'agent' });
h.hire({ handle: 'stranger', kind: 'agent' });
const human = h.staff('human').id, agent = h.staff('agent').id;
h.defineAccount({ name: 'c', provider: 'claude', kind: 'default' });
h.defineAccount({ name: 'o', provider: 'codex', kind: 'default' });
for (const [account, ids] of [['c', ['catalog-claude', 'ambiguous']], ['o', ['catalog-codex', 'ambiguous']]] as const)
  h.db.run('UPDATE accounts SET usage_json=? WHERE name=?', JSON.stringify({ models: ids.map(id => ({ id })) }), account);
let cases = 0;
function fresh(runtime: string) {
  const at = new Date().toISOString();
  h.db.run("UPDATE sessions SET status='done' WHERE staff_id=?", agent);
  return h.db.insert('INSERT INTO sessions(staff_id,status,runtime,account_id,model,prompt,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    agent, 'idle', runtime, h.account(runtime === 'claude' ? 'c' : 'o').id, runtime === 'claude' ? 'claude-opus-5-5' : 'gpt-6-sol', 'waiting work', at, at);
}
function snapshot() {
  return ['sessions', 'events', 'notices'].map(table => h.db.all(`SELECT * FROM ${table} ORDER BY id`));
}
try {
  for (const method of ['requestSwitch', 'requestHandover'] as const) {
    for (const runtime of ['claude', 'codex']) {
      const sid = fresh(runtime), own = runtime === 'claude' ? 'c' : 'o', other = own === 'c' ? 'o' : 'c';
      const ownModel = own === 'c' ? 'claude-sonnet-5-5' : 'gpt-6-sol', otherModel = own === 'c' ? 'gpt-6-sol' : 'claude-sonnet-5-5';
      for (const opts of [{ account: own, model: otherModel }, { model: otherModel }, { model: 'unreported-model' }, { model: 'ambiguous' }]) {
        const before = snapshot();
        assert.throws(() => h[method](human, sid, opts), /not a .* model|provider .* unknown/);
        assert.deepEqual(snapshot(), before, `${method} ${runtime}: rejection mutated state`); cases++;
      }
      const before = snapshot();
      assert.throws(() => h[method](h.staff('stranger').id, sid, { model: ownModel }), /Only a human/);
      assert.deepEqual(snapshot(), before); cases++;
      for (const opts of [{ model: ownModel }, { account: other, model: otherModel }, { model: 'default' }, { model: '' },
        { account: own }, { account: own, model: 'unreported-model' }, { account: own, model: 'ambiguous' },
        { account: own, model: own === 'c' ? 'catalog-claude' : 'catalog-codex' }, ...(own === 'c' ? [{ model: 'sonnet' }, { model: 'opus' }, { model: 'haiku' }] : [])]) {
        const id = fresh(runtime);
        assert.equal(typeof h[method](human, id, opts), 'string'); cases++;
      }
    }
  }
  console.log(`PASS ${cases} session target cases; rejected requests preserve sessions, prompts, events and notices.`);
} finally { h.db.raw.close(); rmSync(home, { recursive: true, force: true }); }

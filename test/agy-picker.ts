// Antigravity pickers: combined model-effort IDs collapse onto the base model and its effort, per account.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'harness-agy-picker-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { Harness } = await import('../src/harness.ts');
const { markAgyAliases, modelOptions } = await import('../src/model-options.ts');
const { parseAgyModels } = await import('../src/accounts.ts');

const LISTED = ['gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)', 'claude-opus-5-5-high\tClaude Opus 5.5 (High)'].join('\n');
try {
  // Exact pairs only: a combined ID is marked when the same catalogue offers its base with that level.
  const parsed = markAgyAliases(parseAgyModels(LISTED));
  const by = (id: string) => parsed.find(m => m.id === id);
  assert.deepEqual(by('gemini-4-neon-high')?.alias_of, { model: 'gemini-4-neon', effort: 'high' });
  assert.deepEqual(by('gemini-4-neon')?.effort_levels, ['low', 'high']);
  assert.equal(by('gemini-4-neon')?.alias_of, undefined);
  assert.equal(by('gemini-pro-orchestrator')?.alias_of, undefined, 'orchestrators stay ordinary models');
  assert.equal(by('gemini-pro-orchestrator')?.effort_levels, undefined, 'orchestrators have no effort slider');
  const partial = markAgyAliases([{ id: 'gemini-4-neon', effort_levels: ['low'] }, { id: 'gemini-4-neon-high' }, { id: 'gemini-4-neon-low' }]);
  assert.equal(partial[1].alias_of, undefined, 'a level the base does not offer keeps its combined ID');
  assert.deepEqual(partial[2].alias_of, { model: 'gemini-4-neon', effort: 'low' });
  console.log('PASS aliases: exact base and level only; orchestrators and unmatched levels stay separate');

  const h = new Harness();
  try {
    h.definePosition({ slug: 'boss', title: 'Boss', can_manage: true });
    h.hire({ handle: 'boss', kind: 'human', position: 'boss' });
    const checked_at = new Date().toISOString();
    const agy = h.defineAccount({ name: 'agy', provider: 'gemini', kind: 'default' });
    h.setAccountUsage(agy.id, { ok: true, checked_at, windows: [], models: parseAgyModels(LISTED) });
    // A Gemini API key catalogue is never collapsed, even with the same IDs.
    const key = h.defineAccount({ name: 'gemini-key', provider: 'gemini', kind: 'api_key_env', value: 'FIXTURE_KEY' });
    h.setAccountUsage(key.id, { ok: true, checked_at, windows: [], models: parseAgyModels(LISTED) });
    assert.ok(h.accountView(h.account('agy')).usage!.models.some(m => m.alias_of), 'agy sign-in marked');
    assert.ok(!h.accountView(h.account('gemini-key')).usage!.models.some(m => m.alias_of), 'API key not marked');

    // Another runnable account where the same combined ID is the only form offered: it stays offered there.
    const claude = h.defineAccount({ name: 'claude', provider: 'claude', kind: 'default' });
    h.setAccountUsage(claude.id, { ok: true, checked_at, windows: [], models: [{ id: 'claude-opus-5-5-high' }] });
    let data = modelOptions(h);
    const row = (id: string, provider = 'gemini') => data.models.find(m => m.id === id && m.provider === provider);
    assert.equal(row('gemini-4-neon-high'), undefined, 'redundant combined ID hidden');
    assert.deepEqual(row('gemini-4-neon')?.effort_by_account, { agy: ['low', 'high'] });
    assert.ok(row('gemini-pro-orchestrator') && !row('gemini-pro-orchestrator')!.effort_by_account);
    assert.deepEqual(row('claude-opus-5-5-high', 'claude')?.accounts, ['claude'], 'only offered ID on another account stays');
    assert.deepEqual(data.agy_accounts, ['agy']);

    // Within one provider row, only the redundant account/model combination goes.
    h.db.run(`UPDATE accounts SET kind='default' WHERE id=?`, key.id);
    h.setAccountUsage(key.id, { ok: true, checked_at, windows: [], models: [{ id: 'gemini-4-neon-high' }] });
    data = modelOptions(h);
    assert.deepEqual(row('gemini-4-neon-high')?.accounts, ['gemini-key'], 'alias redundant on agy, only ID on the other account');
    h.db.run(`UPDATE accounts SET kind='api_key_env' WHERE id=?`, key.id);
    console.log('PASS options: hidden per account, kept where it is the only ID, API keys untouched, agy accounts listed');

    // Saved combined IDs still resolve, with their own effort and with an explicit one.
    h.definePosition({ slug: 'worker', title: 'Worker', worker_model_pairs: [
      { account_id: agy.id, model: 'gemini-4-neon-high' }, { account_id: agy.id, model: 'gemini-4-neon', effort: 'low' }] });
    assert.deepEqual(h.workerModelPairs(h.position('worker')).map(p => [p.model, p.effort ?? null]),
      [['gemini-4-neon-high', null], ['gemini-4-neon', 'low']]);
    console.log('PASS saved roles: combined IDs and base plus effort both save and read back unchanged');
  } finally { h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}

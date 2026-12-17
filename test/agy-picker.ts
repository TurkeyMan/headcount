// Antigravity pickers: combined model-effort IDs collapse onto the base model and its effort, per account.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'harness-agy-picker-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { Harness } = await import('../src/harness.ts');
const { markAgyAliases, modelOptions } = await import('../src/model-options.ts');
const { parseAgyModels, refreshAccount, refreshAccounts } = await import('../src/accounts.ts');
const { selectWorker, WEEK_MS } = await import('../src/worker-selection.ts');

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
    const third = h.account('agy-3p');
    const seen = join(home, 'probe-calls.txt');
    const fake = join(home, 'fixture-agy.mjs');
    const groups = [
      { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Orchestrator', buckets:
        [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: new Date(Date.now() + WEEK_MS / 2).toISOString() }] },
      { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5', buckets:
        [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }] },
    ];
    writeFileSync(fake, [
      "import { appendFileSync } from 'node:fs';",
      "const command = process.argv[2];",
      `appendFileSync(${JSON.stringify(seen)}, command + '\\n');`,
      `console.log(command === 'models' ? ${JSON.stringify(LISTED)} : ${JSON.stringify(JSON.stringify({ command: { data: { groups } } }))});`,
    ].join('\n'));
    process.env.HARNESS_AGY_BIN = fake;
    await Promise.all([refreshAccount(h, agy), refreshAccounts(h, third.name)]);
    assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n').sort(), ['models', 'usage'], 'both buckets share one probe');
    const primaryReading = h.accountView(h.account(agy.id)).usage!;
    const thirdReading = h.accountView(h.account(third.id)).usage!;
    assert.deepEqual(primaryReading.windows.map(w => w.key), ['gemini:gemini-weekly:weekly']);
    assert.deepEqual(thirdReading.windows.map(w => w.key), ['gemini:3p-weekly:weekly']);
    assert.deepEqual(h.db.all<{ account_id: number }>('SELECT account_id FROM usage_samples ORDER BY account_id').map(r => r.account_id), [agy.id, third.id]);
    const entries = [{ account_id: agy.id, model: 'gemini-4-neon' }, { account_id: third.id, model: 'claude-opus-5-5' }];
    const choose = () => selectWorker(entries, [h.account(agy.id), h.account(third.id)], new Map()).choice;
    assert.equal(choose()?.account.id, third.id, 'fresh untouched third-party bucket beats a used account');
    assert.equal(choose()?.score, 0);
    assert.equal(choose()?.resets_at, null);
    h.setAccountUsage(third.id, { ...thirdReading, checked_at: '2025-01-01T00:00:00Z' });
    assert.equal(choose()?.account.id, agy.id, 'stale untouched bucket is unknown');
    h.setAccountUsage(third.id, { ...thirdReading, windows: [{ ...thirdReading.windows[0], used_pct: 10 }] });
    assert.equal(choose()?.account.id, agy.id, 'positive usage without a reset is unknown');
    h.setAccountUsage(third.id, thirdReading);
    h.pauseAccount(third.id, '2099-01-01T00:00:00Z');
    assert.equal(h.accountPause(h.account(agy.id)), null);
    assert.equal(choose()?.account.id, agy.id, 'companion hold does not hold its primary');
    h.pauseAccount(third.id, null);
    h.defineAccount({ name: agy.name, plan: 'ai-pro' });
    assert.equal(h.accountView(h.account(third.id)).plan?.id, 'ai-pro');
    assert.throws(() => h.defineAccount({ name: third.name, plan: 'free' }), /on agy/);
    assert.throws(() => h.deleteAccount(third.name), /Remove agy/);
    const boss = h.staff('boss').id;
    h.setAccountDisabled(boss, third.id, true);
    h.setAccountDisabled(boss, agy.id, true);
    assert.throws(() => h.setAccountDisabled(boss, third.id, false), /Enable agy before enabling/);
    h.setAccountDisabled(boss, agy.id, false);
    assert.ok(h.account(third.id).disabled_at, 'independent disable survives a primary disable and re-enable');
    h.setAccountDisabled(boss, third.id, false);
    console.log('PASS paired refresh, usage partition, untouched quota, independent hold and primary plan');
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
    assert.deepEqual(row('claude-opus-5-5')?.accounts, ['agy-3p']);
    assert.deepEqual(data.agy_accounts, ['agy', 'agy-3p']);
    assert.deepEqual(data.agy_same_sign_in['agy-3p'], ['agy', 'agy-3p']);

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

    h.defineAccount({ name: 'legacy-3p', provider: 'codex' });
    assert.throws(() => h.defineAccount({ name: 'legacy', provider: 'gemini', kind: 'default' }), /legacy-3p is already in use/);
    const legacyId = h.db.insertAccount('legacy', 'gemini', 'default', '', 'keep this note', checked_at, 'claude-opus-5-5');
    h.setAccountUsage(legacyId, { ...primaryReading, windows: [...primaryReading.windows, ...thirdReading.windows],
      models: [...primaryReading.models, ...thirdReading.models], quota_groups: [...primaryReading.quota_groups!, ...thirdReading.quota_groups!] });
    h.db.run('UPDATE accounts SET plan=? WHERE id=?', 'ai-pro', legacyId);
    h.hire({ handle: 'legacy-worker', kind: 'agent', position: 'worker' });
    const worker = h.staff('legacy-worker');
    const sid = h.queuePrompt(worker.id, 'Keep the native session', { position: 'worker' });
    const pending = { pending: { account_id: legacyId, model: 'claude-opus-5-5', by: boss, at: checked_at } };
    h.db.run("UPDATE sessions SET runtime='gemini', account_id=?, model=?, sdk_session_id=?, switch_json=? WHERE id=?",
      legacyId, 'claude-opus-5-5', 'legacy-native', JSON.stringify(pending), sid);
    h.db.run('UPDATE staff SET account_id=?, model=? WHERE id=?', legacyId, 'claude-opus-5-5', worker.id);
    h.db.run('UPDATE positions SET account_id=?, model=?, worker_model_pairs=? WHERE id=?', legacyId, 'claude-opus-5-5',
      JSON.stringify([{ account_id: legacyId, account: 'legacy', model: 'claude-opus-5-5', effort: 'high' }]), h.position('worker').id);
    const ledger = h.db.insert("INSERT INTO ledger (session_id,staff_id,runtime,model,account_id,at) VALUES (?,?,'gemini',?,?,?)",
      sid, worker.id, 'claude-opus-5-5', legacyId, checked_at);
    const upgraded = new Harness(h.db);
    const companion = upgraded.account('legacy-3p-2');
    assert.equal(companion.parent_account_id, legacyId);
    assert.equal(companion.default_model, 'claude-opus-5-5');
    assert.equal(companion.plan, 'ai-pro');
    assert.equal(upgraded.account('legacy').note, 'keep this note');
    assert.equal(upgraded.account('legacy-3p').provider, 'codex');
    assert.equal(upgraded.position('worker').account_id, companion.id);
    assert.deepEqual(upgraded.workerModelPairs(upgraded.position('worker')),
      [{ account_id: companion.id, account: companion.name, model: 'claude-opus-5-5', effort: 'high' }]);
    assert.equal(upgraded.staff(worker.id).account_id, companion.id);
    assert.equal(upgraded.session(sid).account_id, companion.id);
    assert.equal(upgraded.session(sid).sdk_session_id, 'legacy-native');
    assert.equal(upgraded.switchState(upgraded.session(sid)).pending?.account_id, companion.id);
    assert.equal(h.db.get<{ account_id: number }>('SELECT account_id FROM ledger WHERE id=?', ledger)?.account_id, legacyId);
    assert.equal(h.db.all('SELECT 1 FROM usage_samples WHERE account_id=?', legacyId).length, 2);
    assert.equal(new Harness(h.db).account(companion.name).id, companion.id, 'backfill is idempotent');
    upgraded.setAccountUsage(companion.id, thirdReading);
    assert.throws(() => upgraded.deleteAccount('legacy'), /FOREIGN KEY/, 'existing session guard rolls back both deletions');
    assert.equal(upgraded.account(companion.name).id, companion.id);
    h.db.run('UPDATE sessions SET account_id=NULL, switch_json=NULL WHERE id=?', sid);
    upgraded.deleteAccount('legacy');
    assert.throws(() => upgraded.account(companion.name), /No such account/);
    assert.equal(h.db.all("SELECT 1 FROM usage_samples WHERE account_id IS NULL AND account_name IN ('legacy','legacy-3p-2')").length, 3);
    assert.equal(h.db.get<{ account_id: number }>('SELECT account_id FROM ledger WHERE id=?', ledger)?.account_id, legacyId);
    console.log('PASS backfill and deletion preserve history and keep current routing and the native session ID');
  } finally { h.db.raw.close(); }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}

// T-234: a disabled account stays as history but no selection path reaches it (design agreed in C-741).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'harness-account-disable-'));
process.env.HARNESS_HOME = dir;
process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude-profile');
delete process.env.HARNESS_COMPANY; delete process.env.HARNESS_SESSION; delete process.env.HARNESS_TOKEN; delete process.env.HARNESS_ACCOUNT;
const { Harness, RoleAccountUnavailableError } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { callTool } = await import('../src/tools.ts');
const { refreshAccounts } = await import('../src/accounts.ts');
const { secondaryAllows } = await import('../src/web-companies.ts');

const path = join(dir, 'test.db');
let h = new Harness(new DB(path));
try {
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const boss = h.staff('boss').id, as = (args: object) => JSON.parse(callTool({ h, staffId: boss }, 'account_define', args));
  const opus = 'claude-opus-5-5', gpt = 'gpt-6.1-sol', reset = new Date(Date.now() + 3 * 86400_000).toISOString();
  const usage = (id: string, key: string, pct: number) => ({ ok: true, checked_at: new Date().toISOString(), models: [{ id, default: true }], default_model: id,
    windows: [{ label: 'Weekly', key, used_pct: pct, duration_ms: 7 * 86400_000, resets_at: reset }] });
  // The stray fixture account is the least used, so before T-234 every empty-list role picked it.
  const fixture = h.defineAccount({ name: 'fixture-runtime', provider: 'claude', kind: 'default' });
  h.setAccountUsage(fixture.id, usage(opus, 'claude:seven_day', 1));
  h.setAccountUsage(h.account('claude').id, usage(opus, 'claude:seven_day', 40));
  h.setAccountUsage(h.account('codex').id, usage(gpt, 'codex:codex:secondary:10080', 60));
  h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker' });   // empty account and model lists
  const spawn = (extra: object = {}) => { const r = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', ...extra }); return h.session(Number(r.session.slice(2))); };
  assert.equal(spawn().account_id, fixture.id, 'precondition: the fixture account wins selection while enabled');

  // ── explicit references are refused, not remapped (option a) ──
  h.definePosition({ slug: 'pinned', title: 'Pinned', kind: 'worker', account: 'fixture-runtime' });
  h.definePosition({ slug: 'paired', title: 'Paired', kind: 'worker', worker_model_pairs: [{ account_id: fixture.id, model: opus }] });
  const held = spawn({ account: 'fixture-runtime', model: opus });   // a person override, and a live session pinned to the account
  const overridden = h.staff(held.staff_id).handle;
  assert.throws(() => as({ name: 'fixture-runtime', disabled: true }), (e: Error) => /still named by staff @/.test(e.message) && /pinned/.test(e.message) && /paired/.test(e.message));
  assert.equal(h.account(fixture.id).disabled_at, null, 'a refused disable changes nothing');
  h.setStaff(overridden, { account: '' });
  h.definePosition({ slug: 'pinned', account: '' });
  h.definePosition({ slug: 'paired', worker_model_pairs: [] });
  const sessionsBefore = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE account_id=?', fixture.id)!.n;
  const disabled = as({ name: 'fixture-runtime', disabled: true, disabled_reason: 'stray T-229 fixture' });
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.disabled_reason, 'stray T-229 fixture');
  assert.deepEqual(disabled.live_sessions_left_running.includes(`S-${held.id}`), true, 'live sessions on it are reported');
  assert.equal(h.session(held.id).account_id, fixture.id, 'a pinned live session is left as it is');
  const ev = h.db.get<{ type: string; actor_id: number }>(`SELECT * FROM events WHERE type='account.disabled' ORDER BY id DESC LIMIT 1`)!;
  assert.equal(ev.actor_id, boss);
  console.log('PASS disabling refuses explicit references, then disables with an audited event and reports live sessions');

  // ── no automatic selection path reaches it ──
  for (let i = 0; i < 4; i++) {
    const s = spawn();
    assert.notEqual(s.account_id, fixture.id, 'an empty-list role never selects a disabled account');
    const selected = h.db.get<{ payload: string }>(`SELECT payload FROM events WHERE type='session.selected' AND entity_id=? ORDER BY id DESC LIMIT 1`, s.id)!;
    assert.ok(JSON.parse(selected.payload).excluded.some((x: any) => x.account === 'fixture-runtime' && /account disabled/.test(x.reason)), 'shown as excluded');
  }
  h.definePosition({ slug: 'models', title: 'Models', kind: 'worker', worker_models: [opus] });
  assert.equal(h.session(Number(h.spawnWorker({ by: boss, position: 'models', brief: 'w' }).session.slice(2))).account_id, h.account('claude').id, 'model lists skip it');
  process.env.HARNESS_ACCOUNT = 'fixture-runtime';
  assert.equal(h.defaultAccount()?.name, 'claude', 'HARNESS_ACCOUNT naming a disabled account falls back');
  assert.match(h.disabledDefaultAccountWarning() ?? '', /HARNESS_ACCOUNT names account fixture-runtime, which is disabled.*use claude instead/);
  delete process.env.HARNESS_ACCOUNT;
  assert.equal(h.disabledDefaultAccountWarning(), null);
  assert.deepEqual(await refreshAccounts(h, 'fixture-runtime'), [], 'a disabled account is not probed');
  console.log('PASS empty-list roles, model lists and the default account never select it');

  // ── explicit choices of it are refused ──
  assert.throws(() => h.setStaff(overridden, { account: 'fixture-runtime' }), /fixture-runtime is disabled/);
  assert.throws(() => h.definePosition({ slug: 'pinned', account: 'fixture-runtime' }), /disabled/);
  assert.throws(() => h.definePosition({ slug: 'paired', worker_model_pairs: [{ account_id: fixture.id, model: opus }] }), /disabled/);
  assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'w', account: 'fixture-runtime' }), /disabled/);
  const other = spawn();
  assert.throws(() => h.requestSwitch(boss, other.id, { account: 'fixture-runtime' }), /fixture-runtime is disabled/);
  assert.throws(() => h.requestHandover(boss, other.id, { account: 'fixture-runtime' }), /fixture-runtime is disabled/);
  // A session pinned to it keeps its sign-in: a model switch in place is allowed. A handover successor is a new session:
  // it gets the normal filtered selection instead of inheriting the disabled account (C-741).
  assert.match(h.requestSwitch(boss, held.id, { model: opus }), /switches to/);
  h.setSwitchState(held.id, {});
  h.requestHandover(boss, held.id, {});
  const { to } = h.handOver(held.id, 'Brief: '.padEnd(120, 'where things stand, decisions, next steps, files and chats. '));
  const successor = h.session(to);
  assert.notEqual(successor.account_id, fixture.id, 'the successor never inherits the disabled account');
  assert.equal(h.account(successor.account_id!).disabled_at, null);
  assert.ok(h.db.get(`SELECT 1 FROM events WHERE type='session.selected' AND entity_id=?`, to), 'the reselection is recorded');
  console.log('PASS explicit targets refuse it; a pinned session may switch in place; a handover successor is reselected');

  // ── history stays attributed ──
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM sessions WHERE account_id=?', fixture.id)!.n, sessionsBefore, 'no session reference is nulled');
  const listed = JSON.parse(callTool({ h, staffId: boss }, 'account_list', {})).find((a: any) => a.name === 'fixture-runtime');
  assert.equal(listed.disabled, true);
  assert.ok(h.usageHistory(fixture.id), 'usage history is still readable');
  console.log('PASS the account, its sessions and usage history remain visible and attributed');

  // ── every account for a provider disabled: refuse visibly, never recreate ──
  h.hire({ handle: 'loner', kind: 'agent' });   // seatless: resolves its account at run time
  const loner = h.staff('loner').id;
  const early = h.queuePrompt(loner, 'queued while the default was enabled');
  h.emit({ type: 'test.ping', entity: ['staff', loner], summary: 'a notice waiting for the loner', notify: [loner] });
  as({ name: 'claude', disabled: true });
  // The host claim refuses rather than starting it on the disabled default (or a substitute); the input stays queued.
  const logs: string[] = [], { Host } = await import('../src/host.ts');
  const host = new Host(h, { log: line => logs.push(line), backends: {} });
  await host.runTurn(early);
  assert.equal(h.session(early).status, 'queued');
  assert.equal(h.session(early).account_id, null);
  assert.equal(h.session(early).prompt, 'queued while the default was enabled');
  const recorded = h.staff(loner);
  assert.match(recorded.start_error ?? '', new RegExp(`S-${early} is waiting: the default account claude is disabled`), 'T-222 start_error written for the agent page');
  assert.ok(recorded.start_error_at);
  await host.runTurn(early);
  assert.equal(logs.filter(l => /cannot start @loner: .*the default account claude is disabled/.test(l)).length, 1, 'logged once per reason');
  assert.equal(h.staff(loner).start_error_at, recorded.start_error_at, 'the row is not rewritten for the same reason');
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE staff_id=? AND delivered_at IS NULL', loner)!.n, 1, 'its notices stay pending');
  // Recovery: once an enabled default exists the same queued session claims, and the start failure clears.
  as({ name: 'claude', disabled: false });
  await host.runTurn(early);
  // With no backend the turn then fails; depending on how the platform's spawn error is classified it may be requeued
  // for retry, so status is not the signal. The claim pinned the enabled account and issued the session token.
  const claimed = h.db.get<{ account_id: number | null; token: string | null }>('SELECT account_id, token FROM sessions WHERE id=?', early)!;
  assert.equal(claimed.account_id, h.account('claude').id, `the waiting session claimed on the re-enabled default (logs: ${logs.slice(-3).join(' | ')})`);
  assert.ok(claimed.token, 'the claim ran its first-run step');
  assert.equal(h.staff(loner).start_error, null, 'start_error cleared when the session starts');
  as({ name: 'claude', disabled: true });
  h.db.run(`UPDATE sessions SET status='cancelled', ended_at=? WHERE staff_id=? AND status IN ('queued','running','idle')`, new Date().toISOString(), loner);
  const before = h.accounts().length;
  assert.throws(() => h.queuePrompt(h.staff('loner').id, 'hi'), (e: Error) => e instanceof RoleAccountUnavailableError && /default account .* is disabled/.test(e.message));
  as({ name: 'codex', disabled: true });
  assert.throws(() => spawn(), (e: Error) => e instanceof RoleAccountUnavailableError && /account disabled/.test(e.message));
  h.db.raw.close();
  h = new Harness(new DB(path));
  assert.equal(h.accounts().length, before, 'ensureDefaultAccounts does not recreate a disabled default');
  assert.ok(h.accounts().every(a => a.disabled_at), 'nor re-enable one');
  console.log('PASS with every account disabled selection refuses visibly and nothing is recreated');

  // ── reversible; still denied to secondary companies ──
  const enabled = JSON.parse(callTool({ h, staffId: h.staff('boss').id }, 'account_define', { name: 'claude', disabled: false }));
  assert.equal(enabled.disabled, false);
  assert.ok(h.db.get(`SELECT 1 FROM events WHERE type='account.enabled'`));
  assert.equal(h.queuePrompt(h.staff('loner').id, 'hi') > 0, true, 'a re-enabled default serves seatless sessions again');
  assert.equal(secondaryAllows('POST /api/tool/:name', 'account_define', { name: 'x', disabled: true }), false);
  console.log('PASS re-enabling restores selection; account_define stays denied to secondary companies');
} finally {
  h.db.raw.close();
  rmSync(dir, { recursive: true, force: true });
}

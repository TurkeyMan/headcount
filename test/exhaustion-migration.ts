// A role's exhaustion setting: queued work on an exhausted account waits (off), switches (swap) or hands over (handover).
// Disposable in-memory fixtures; the host's dispatch loop runs for real with the provider turn replaced by a recorder.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
const home = mkdtempSync(join(tmpdir(), 'harness-exhaustion-migration-'));
process.env.HARNESS_HOME = home;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, LIMIT_RESUME } = await import('../src/host.ts');
const { recordsFor } = await import('../src/records.ts');
const { quotaReply } = await import('../src/quota-hold.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');

const HELD = '2099-01-01T00:00:00.000Z';
type Mode = 'off' | 'swap' | 'handover' | undefined;
function fixture(mode: Mode, opts: { personAccount?: boolean; personModel?: string } = {}) {
  const db = new DB(':memory:'), h = new Harness(db);
  const a = h.defineAccount({ name: 'alpha', provider: 'claude', kind: 'config_dir', value: join(home, 'alpha') });
  const b = h.defineAccount({ name: 'beta', provider: 'claude', kind: 'config_dir', value: join(home, 'beta') });
  const c = h.defineAccount({ name: 'gamma', provider: 'claude', kind: 'config_dir', value: join(home, 'gamma') });
  seedModelCatalog(h, 'alpha', 'claude-opus-5-5');
  h.setAccountUsage(b.id, { ok: true, checked_at: new Date().toISOString(), default_model: 'claude-opus-5-5', windows: [],
    models: [{ id: 'claude-opus-5-5', default: true, effort_levels: ['low', 'medium', 'high'] }] });
  seedModelCatalog(h, 'gamma', 'claude-opus-5-5', 'claude-sonnet-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager', kind: 'worker',
    worker_model_pairs: [{ account_id: a.id, model: 'claude-opus-5-5' }, { account_id: b.id, model: 'claude-opus-5-5', effort: 'high' }, { account_id: c.id, model: 'claude-opus-5-5' }],
    ...(mode === undefined ? {} : { exhaustion_migration: mode }) });
  const boss = h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const me = h.hire({ handle: 'agent', kind: 'agent', position: 'worker', manager: 'boss' });
  if (opts.personAccount) h.db.run('UPDATE staff SET account_id=?, model=? WHERE id=?', a.id, opts.personModel ?? null, me.id);
  else if (opts.personModel) h.db.run('UPDATE staff SET model=? WHERE id=?', opts.personModel, me.id);
  const ticket = h.createTicket({ by: boss.id, title: 'Fixture work', assignee: me.handle });
  const sid = h.queuePrompt(me.id, 'original task', { ticket_id: ticket, conversations: [41], wake: ['addressed'] });
  // Pin the session to alpha, as automatic selection may have, with an effort override and a native session behind it.
  h.db.run("UPDATE sessions SET account_id=?, model='claude-opus-5-5', runtime='claude', effort='low', sdk_session_id='native-1' WHERE id=?", a.id, sid);
  h.pauseAccount(a.id, HELD, 'weekly limit reached');
  for (const s of h.staffList()) h.takeNotices(s.id);
  const logs: string[] = [];
  const host = new Host(h, { maxConcurrent: 5, debounceMs: 0, log: line => logs.push(line) });
  host['usageDue'] = Infinity; host['clockDue'] = Infinity;
  const dispatched: number[] = [];
  host['runTurn'] = async (id: number) => { dispatched.push(id); };
  const events = (type: string) => h.db.all<{ summary: string; actor_id: number | null; payload: string }>('SELECT summary, actor_id, payload FROM events WHERE type=? ORDER BY id', type);
  const sessions = () => h.db.all<{ id: number; status: string }>('SELECT id, status FROM sessions WHERE staff_id=? ORDER BY id', me.id);
  return { h, host, a, b, c, me, boss, sid, ticket, dispatched, events, sessions, logs };
}
let checks = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);

{
  const f = fixture('swap');
  const fable = 'claude-fable-5-2', opus = 'claude-opus-5-5';
  seedModelCatalog(f.h, f.a.name, fable, opus);
  f.h.pauseAccount(f.a.id, HELD, 'weekly limit', { since: Date.now(), keys: ['claude:model:Fable'] });
  const server = await new Promise<ReturnType<typeof startWeb>>(ready => {
    const web = startWeb(f.h, { me: f.boss.handle, port: 0, onListening: () => ready(web) });
  });
  const activity = async () => {
    const response = await fetch(`${server.url}/api/state`);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const { state, held_until } = body.staff.find((row: { handle: string }) => row.handle === f.me.handle);
    return [state, held_until];
  };
  try {
    assert.deepEqual(await activity(), ['queued', null]);
    f.host.tick();
    assert.deepEqual(f.dispatched, [f.sid]);
    assert.equal(f.events('session.migrated').length, 0, 'an unaffected session stays on its account');
    f.dispatched.length = 0;

    f.h.requestSwitch(f.boss.id, f.sid, { model: fable });
    assert.deepEqual(await activity(), ['held', HELD]);
    f.host.tick();
    assert.deepEqual(f.dispatched, [], 'a model-only switch into the held bucket waits');

    f.h.setSwitchState(f.sid, {});
    f.h.db.run('UPDATE sessions SET model=? WHERE id=?', fable, f.sid);
    assert.deepEqual(await activity(), ['held', HELD]);
    f.h.requestSwitch(f.boss.id, f.sid, { model: opus });
    assert.deepEqual(await activity(), ['queued', null]);
    f.host.tick();
    assert.deepEqual(f.dispatched, [f.sid], 'a model-only switch out of the held bucket dispatches');

    f.dispatched.length = 0;
    f.h.setSwitchState(f.sid, {});
    f.host.tick();
    assert.equal(f.events('session.migrated').length, 1, 'Fable still follows its role migration setting');
    assert.deepEqual(f.dispatched, []);
    f.host.tick();
    assert.deepEqual(f.dispatched, [f.sid]);
  } finally {
    await server.close();
    f.h.db.raw.close();
  }
  ok('model-scoped holds govern dispatch, queued swaps, staff status and role migration');
}

for (const mode of [undefined, 'off'] as const) {
  const f = fixture(mode);
  for (let i = 0; i < 3; i++) f.host.tick();
  assert.deepEqual(f.dispatched, []);
  assert.equal(f.h.switchState(f.h.session(f.sid)).pending, undefined);
  assert.equal(f.events('session.migrated').length + f.events('session.migration_waiting').length, 0);
  assert.equal(f.h.position('worker').exhaustion_migration ?? null, null, 'off is stored as the default');
  f.h.pauseAccount(f.a.id, null);
  f.host.tick();
  assert.deepEqual(f.dispatched, [f.sid], 'recovery: the work runs on its own account once the hold lifts');
  ok(`${mode ?? 'unset'}: queued work waits silently on its exhausted account and resumes there`);
}

{
  const f = fixture('swap');
  f.host.tick();
  const st = f.h.switchState(f.h.session(f.sid));
  assert.equal(st.pending?.account_id !== f.a.id && !!st.pending?.account_id, true);
  assert.equal(st.pending!.by, null, 'an automatic switch is the host\'s, not a person\'s');
  assert.equal(st.pending!.effort, null, 'the old session effort override is cleared');
  assert.deepEqual(st.pending!.auto, { reason: 'weekly limit reached', from: 'alpha' });
  assert.deepEqual(f.dispatched, [], 'nothing starts in the tick that moved it');
  const [moved] = f.events('session.migrated');
  assert.equal(moved.actor_id, null); assert.match(moved.summary, /alpha ran out/);
  assert.equal(JSON.parse(moved.payload).mode, 'swap');
  f.host.tick(); f.host.tick();
  assert.deepEqual(f.dispatched, [f.sid, f.sid], 'it dispatches toward its pending target, never re-migrates');
  assert.equal(f.events('session.migrated').length, 1);
  // The switch itself, as the host applies it when the turn starts.
  const target = f.h.account(st.pending!.account_id!);
  const note = await f.host['applySwitch'](f.h.session(f.sid), join(home, 'swap-home'), f.me);
  const row = f.h.session(f.sid);
  assert.equal(row.account_id, target.id); assert.equal(row.effort, null);
  assert.equal(f.h.sessionEffort(row).value, target.name === 'beta' ? 'high' : null, 'effort comes from the target pair, not the old override');
  assert.match(note!, /account alpha ran out of quota \(weekly limit reached\)/);
  assert.match(note!, /full history came with it/);
  const [switched] = f.events('session.switched');
  assert.equal(switched.actor_id, null); assert.match(switched.summary, /because alpha ran out/);
  ok('swap: the same session moves to another role pair at its next turn, attributed to the host');
}

{
  const f = fixture('handover');
  f.host.tick();
  const [source, next] = f.sessions();
  assert.equal(source.id, f.sid); assert.equal(source.status, 'done');
  assert.equal(next.status, 'queued');
  const succ = f.h.session(next.id), old = f.h.session(f.sid);
  assert.equal(f.h.switchState(old).to_session, next.id);
  assert.equal(old.prompt, null, 'the input left the source');
  assert.match(succ.prompt!, /Host-written brief/);
  assert.match(succ.prompt!, new RegExp(`S-${f.sid}`));
  assert.match(succ.prompt!, /Fixture work/);
  assert.equal(succ.prompt!.split('original task').length - 1, 1, 'the waiting input travels once, apart from the brief');
  assert.deepEqual(JSON.parse(succ.prompt_convs), [41]);
  assert.ok(JSON.parse(succ.prompt_wake!).includes('addressed'));
  assert.equal(succ.effort, null);
  const st = f.h.switchState(succ);
  assert.notEqual(st.pending?.account_id, f.a.id); assert.equal(st.pending?.by, null);
  for (let i = 0; i < 3; i++) f.host.tick();
  assert.ok(f.dispatched.every(id => id === next.id) && f.dispatched.length === 3, 'the source never dispatches beside its successor');
  // A restarted host over the same records finds nothing more to move.
  const again = new Host(f.h, { maxConcurrent: 5, debounceMs: 0, log: () => {} });
  again['usageDue'] = Infinity; again['clockDue'] = Infinity; again['runTurn'] = async () => {};
  again.tick(); again.tick();
  assert.equal(f.sessions().length, 2); assert.equal(f.events('session.migrated').length, 1);
  assert.equal(JSON.parse(f.events('session.migrated')[0].payload).to_session, next.id);
  const [handed] = f.events('session.handover');
  assert.equal(handed.actor_id, null, 'the host, not the agent, handed it over');
  assert.match(handed.summary, new RegExp(`^The host handed @agent's S-${f.sid} over to S-${next.id}`));
  assert.equal(JSON.parse(handed.payload).by, 'host');
  // An ordinary handover the agent gives itself stays the agent's.
  const own = fixture(undefined);
  const result = own.h.handOver(own.sid, 'Where things stand: the fixture task is half done; next step is to finish it and report on the ticket with the results.');
  const [mine] = own.events('session.handover');
  assert.equal(mine.actor_id, own.me.id);
  assert.match(mine.summary, new RegExp(`^@agent handed S-${own.sid} over to S-${result.to}`));
  assert.equal(JSON.parse(mine.payload).by, 'agent');
  ok('handover: a fresh session starts from a labelled host brief; the source closes in the same step and is never duplicated');
}

{
  const f = fixture('swap');
  f.h.pauseAccount(f.b.id, HELD, 'limit'); f.h.pauseAccount(f.c.id, HELD, 'limit');
  for (let i = 0; i < 3; i++) f.host.tick();
  assert.deepEqual(f.dispatched, []);
  assert.equal(f.h.switchState(f.h.session(f.sid)).pending, undefined);
  const waits = f.events('session.migration_waiting');
  assert.equal(waits.length, 1, 'reported once per reason, not per tick');
  assert.match(waits[0].summary, /No eligible account\/model pair/);
  f.h.pauseAccount(f.c.id, null);
  f.host.tick(); f.host.tick();
  assert.equal(f.h.switchState(f.h.session(f.sid)).pending?.account_id, f.c.id, 'an alternative that recovers is used');
  assert.deepEqual(f.dispatched, [f.sid]);
  ok('no alternative: the work stays queued, reported once, and moves when one recovers');
}

{
  const f = fixture('handover', { personAccount: true });
  assert.equal(f.h.switchState(f.h.session(f.sid)).explicit, undefined, 'account only is not a pinned pair');
  for (let i = 0; i < 3; i++) f.host.tick();
  assert.deepEqual(f.dispatched, []); assert.equal(f.sessions().length, 1);
  const waits = f.events('session.migration_waiting');
  assert.equal(waits.length, 1); assert.match(waits[0].summary, /own account setting/);
  ok('a person\'s own account setting waits on that account');
}

{
  // The person's own pair, queued through the normal path, is marked explicit and never moved.
  const f = fixture('swap', { personAccount: true, personModel: 'claude-opus-5-5' });
  assert.equal(f.h.switchState(f.h.session(f.sid)).explicit, true);
  for (let i = 0; i < 2; i++) f.host.tick();
  assert.deepEqual(f.dispatched, []); assert.equal(f.h.switchState(f.h.session(f.sid)).pending, undefined);
  assert.match(f.events('session.migration_waiting')[0].summary, /pinned/);
  f.h.pauseAccount(f.a.id, null);
  f.host.tick();
  assert.deepEqual(f.dispatched, [f.sid], 'it runs on its own account after the reset');
  ok('a pinned account/model pair waits on its own account');
}

{
  // Fresh usage at 100% with no hold yet: a role that moves work moves it before spending a turn; a role that waits starts as before.
  const exhaust = (f: ReturnType<typeof fixture>) => {
    f.h.pauseAccount(f.a.id, null);
    const resets = new Date(Date.now() + 3 * 86400_000).toISOString();
    f.h.setAccountUsage(f.a.id, { ok: true, checked_at: new Date().toISOString(), default_model: 'claude-opus-5-5',
      models: [{ id: 'claude-opus-5-5', default: true }],
      windows: [{ label: 'Weekly', key: 'claude:seven_day', used_pct: 100, duration_ms: 7 * 86400_000, resets_at: resets }] });
    return resets;
  };
  const moving = fixture('swap'); const resets = exhaust(moving);
  moving.host.tick();
  assert.deepEqual(moving.dispatched, []);
  assert.deepEqual(moving.h.switchState(moving.h.session(moving.sid)).pending?.auto, { reason: 'claude:seven_day used up', from: 'alpha' });
  assert.equal(JSON.parse(moving.events('session.migrated')[0].payload).until, resets);
  assert.equal(moving.h.accountPause(moving.h.account(moving.a.id)), null, 'no pause is written from a reading');
  moving.host.tick();
  assert.deepEqual(moving.dispatched, [moving.sid]);
  const waiting = fixture('off'); exhaust(waiting);
  waiting.host.tick();
  assert.deepEqual(waiting.dispatched, [waiting.sid], 'off: unchanged, the turn starts and a limit hit pauses the account');
  ok('a fresh reading at 100% moves work for a role that moves it, and changes nothing for a role that waits');
}

{
  // Both exclusions with the role set to move work: only the unpinned agent moves.
  const f = fixture('handover');
  const pinned = f.h.hire({ handle: 'pinned', kind: 'agent', position: 'worker', manager: 'boss' });
  const own = f.h.hire({ handle: 'own', kind: 'agent', position: 'worker', manager: 'boss' });
  f.h.db.run("UPDATE staff SET account_id=?, model='claude-opus-5-5' WHERE id=?", f.a.id, pinned.id);
  f.h.db.run('UPDATE staff SET account_id=? WHERE id=?', f.a.id, own.id);
  f.h.pauseAccount(f.a.id, null);   // their sessions were queued before alpha ran out
  const p = f.h.queuePrompt(pinned.id, 'pinned task'), o = f.h.queuePrompt(own.id, 'own task');
  f.h.pauseAccount(f.a.id, HELD, 'weekly limit reached');
  f.h.db.run("UPDATE sessions SET account_id=?, model='claude-opus-5-5', runtime='claude' WHERE id IN (?,?)", f.a.id, p, o);
  for (const s of f.h.staffList()) f.h.takeNotices(s.id);
  f.host.tick(); f.host.tick();
  assert.equal(f.h.session(f.sid).status, 'done', 'the unpinned agent handed over');
  assert.equal(f.h.session(p).status, 'queued'); assert.equal(f.h.session(o).status, 'queued');
  assert.equal(f.h.db.all('SELECT id FROM sessions WHERE staff_id IN (?,?)', pinned.id, own.id).length, 2, 'no successor for either');
  assert.equal(f.dispatched.filter(id => id === p || id === o).length, 0);
  assert.deepEqual(f.events('session.migration_waiting').map(e => JSON.parse(e.payload).reason).sort(),
    ['its account and model are pinned', 'the agent\'s own account setting is kept']);
  ok('pinned pairs and own-account settings both wait while the rest of the role moves');
}

{
  const f = fixture('swap', { personModel: 'claude-sonnet-5-5' });
  f.host.tick();
  assert.equal(f.h.switchState(f.h.session(f.sid)).pending?.account_id, f.c.id, 'only gamma lists the person\'s model');
  assert.equal(f.h.switchState(f.h.session(f.sid)).pending?.model, 'claude-sonnet-5-5');
  ok('a person\'s model-only setting narrows the alternatives');
}

{
  // A switch someone asked for wins, and the dispatcher waits on its target, not on the account it leaves.
  const f = fixture('handover');
  f.h.pauseAccount(f.b.id, HELD, 'limit');
  f.h.requestSwitch(f.boss.id, f.sid, { account: 'beta', model: 'claude-opus-5-5' });
  f.host.tick(); f.host.tick();
  assert.deepEqual(f.dispatched, []); assert.equal(f.sessions().length, 1);
  assert.equal(f.events('session.migrated').length, 0);
  f.h.pauseAccount(f.b.id, null);
  f.host.tick();
  assert.deepEqual(f.dispatched, [f.sid], 'a switch off a held account dispatches once its target is free');
  ok('a requested switch takes precedence and is gated on its target account');
}

{
  const f = fixture('swap');
  f.host['opts'].coordinated = {} as never;
  f.host.tick(); f.host.tick();
  assert.deepEqual(f.dispatched, []); assert.equal(f.h.switchState(f.h.session(f.sid)).pending, undefined);
  assert.equal(f.events('session.migration_waiting').length, 0);
  ok('a coordinated provider keeps its own handling');
}

// A handover someone asks for, when the session's account cannot write the brief.
const say = (f: ReturnType<typeof fixture>, ...said: [role: 'user' | 'assistant', text: string][]) =>
  recordsFor(f.h.context).appendGemini(f.sid, 'native-1', said.map(([role, text]) => ({ role, kind: 'text' as const, text })));
const QUOTA = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h17m26s.\n';
for (const how of ['hold', 'reading'] as const) {
  const f = fixture(undefined);
  rmSync(recordsFor(f.h.context).recordPath(f.sid), { force: true }); recordsFor(f.h.context).forgetRecord(f.sid);   // fixtures share session ids
  for (let i = 1; i <= 12; i++) say(f, ['user', 'question ' + i + '.'], ['assistant', 'answer ' + i + '.']);
  say(f, ['user', 'never answered'], ['assistant', QUOTA], ['user', 'x'.repeat(5000)]);
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL, prompt_convs='[]' WHERE id=?", f.sid);
  if (how === 'reading') {
    f.h.pauseAccount(f.a.id, null);
    f.h.setAccountUsage(f.a.id, { ok: true, checked_at: new Date().toISOString(), windows: [{ key: 'claude:seven_day', label: 'Weekly', used_pct: 100, resets_at: HELD }],
      models: [{ id: 'claude-opus-5-5' }] } as never);
  }
  const said = f.h.requestHandover(f.boss.id, f.sid, { account: 'beta', model: 'claude-opus-5-5', effort: 'high', note: 'finish the fixture' });
  assert.match(said, /alpha is out of quota.*Handed over to S-\d+ on claude-opus-5-5 on beta/);
  const [source, next] = f.sessions(), prompt = f.h.session(next.id).prompt!;
  assert.deepEqual([source.status, next.status], ['done', 'queued']);
  assert.match(prompt, /@boss asked for this handover/); assert.match(prompt, /finish the fixture/);
  assert.match(prompt, new RegExp(`S-${f.sid}'s record`)); assert.match(prompt, /record_read/);
  assert.doesNotMatch(prompt, /Write a brief for your successor|Individual quota reached/);
  assert.match(prompt, /The last 10 messages/); assert.match(prompt, /\[to you\] never answered/); assert.match(prompt, /\[… cut\]/);
  assert.match(prompt, /\[you\] answer 9\./); assert.doesNotMatch(prompt, /question 8\./);
  assert.equal(f.h.switchState(f.h.session(next.id)).pending?.account_id, f.b.id);
  assert.equal(JSON.parse(f.events('session.handover')[0].payload).by, 'host');
  f.host.tick();
  assert.deepEqual(f.dispatched, [next.id], 'the successor starts; the source does not');
  ok(`a requested handover off an account with no quota (${how}) goes ahead at once with a host-written brief and the last messages`);
}
{
  // The account runs out while the agent is writing the brief: the host takes over when the turn comes back.
  const f = fixture(undefined);
  f.h.pauseAccount(f.a.id, null);
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL, prompt_convs='[]' WHERE id=?", f.sid);
  assert.match(f.h.requestHandover(f.boss.id, f.sid, { account: 'beta', model: 'claude-opus-5-5' }), /^Asked @agent to hand over/);
  const ask = f.h.session(f.sid).prompt!;
  assert.match(ask, /Write a brief for your successor/);
  f.h.db.run('UPDATE sessions SET prompt=? WHERE id=?', LIMIT_RESUME + '\n\n' + ask + '\n\nsomething else', f.sid);
  f.h.pauseAccount(f.a.id, HELD, 'weekly limit reached');
  f.host.tick();
  const [source, next] = f.sessions(), prompt = f.h.session(next.id).prompt!;
  assert.deepEqual([source.status, next.status], ['done', 'queued']);
  assert.match(prompt, /something else/);
  assert.doesNotMatch(prompt, /Write a brief for your successor|The limit has reset/);
  ok('an account that runs out before the brief is given is handed over by the host');
}
{
  // With nowhere else to go the request is left for the agent.
  const f = fixture(undefined);
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", f.sid);
  assert.match(f.h.requestHandover(f.boss.id, f.sid, {}), /^Asked @agent to hand over/);
  f.host.tick();
  assert.equal(f.sessions().length, 1);
  // Cancelling takes the request back, and the session is idle as before.
  assert.match(f.h.cancelSwitch(f.boss.id, f.sid), /^Cancelled S-\d+'s handover/);
  const s = f.h.session(f.sid);
  assert.deepEqual([s.status, s.prompt, f.h.switchState(s).handover], ['idle', null, undefined]);
  assert.throws(() => f.h.cancelSwitch(f.boss.id, f.sid), /no pending model swap or handover/);
  // Other waiting input stays, and an agent already at work on the brief is told to stop.
  f.h.queuePrompt(f.me.id, 'other work');
  f.h.requestHandover(f.boss.id, f.sid, {});
  f.h.cancelSwitch(f.boss.id, f.sid);
  assert.deepEqual([f.h.session(f.sid).status, f.h.session(f.sid).prompt], ['queued', 'other work']);
  f.h.requestHandover(f.boss.id, f.sid, {});
  f.h.db.run("UPDATE sessions SET status='running', prompt=NULL WHERE id=?", f.sid);
  f.h.cancelSwitch(f.boss.id, f.sid);
  assert.match(f.h.session(f.sid).prompt!, /Handover cancelled by @boss.*Do not call handover_give/);
  // Asking for a swap replaces a waiting handover.
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", f.sid);
  f.h.requestHandover(f.boss.id, f.sid, {});
  f.h.requestSwitch(f.boss.id, f.sid, { account: 'beta', model: 'claude-opus-5-5' });
  const st = f.h.switchState(f.h.session(f.sid));
  assert.equal(st.handover, undefined); assert.equal(st.pending?.account_id, f.b.id);
  ok('a waiting handover can be cancelled, and a swap replaces it');
}
{
  const at = Date.parse('2026-01-01T00:00:00Z');
  assert.deepEqual(quotaReply(QUOTA, at), { reason: 'Individual quota reached', until: '2026-01-03T20:17:26.000Z' });
  assert.equal(quotaReply('Some work first.\n\n⚠ Individual quota reached. Resets in 12m.', at)?.until, '2026-01-01T00:12:00.000Z');
  assert.deepEqual(quotaReply('⚠ Individual quota reached.', at), { reason: 'Individual quota reached' });
  assert.equal(quotaReply('It said "⚠ Individual quota reached." and then I moved on.\nDone.', at), null);
  assert.equal(quotaReply('Individual quota reached is what it prints.', at), null);
  ok('only Antigravity\'s own closing line counts as its quota running out');
}

{
  const f = fixture(undefined);
  const set = (value: unknown) => callTool({ h: f.h, staffId: f.boss.id }, 'position_define', { slug: 'worker', exhaustion_migration: value });
  set('handover'); assert.equal(f.h.position('worker').exhaustion_migration, 'handover');
  set('swap'); assert.equal(f.h.position('worker').exhaustion_migration, 'swap');
  callTool({ h: f.h, staffId: f.boss.id }, 'position_define', { slug: 'worker', title: 'Worker (renamed)' });
  assert.equal(f.h.position('worker').exhaustion_migration, 'swap', 'an unrelated edit keeps it');
  set('off'); assert.equal(f.h.position('worker').exhaustion_migration, null);
  set('swap'); set(null); assert.equal(f.h.position('worker').exhaustion_migration, null);
  assert.throws(() => f.h.definePosition({ slug: 'worker', exhaustion_migration: 'move' as never }), /exhaustion_migration must be/);
  assert.throws(() => set('sideways'), /Bad arguments for position_define: exhaustion_migration/);
  ok('position_define stores off/swap/handover, keeps it on unrelated edits and refuses other values');
}

rmSync(home, { recursive: true, force: true });
console.log(`all ${checks} exhaustion migration checks passed`);

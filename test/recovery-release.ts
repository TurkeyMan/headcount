// T-291: operator release of a recovery-held session (design V-884, policy D-151). In-process and model-free: ownership from
// fixtureHostOwnership, a disposable home per case, the web server on an ephemeral loopback port. No live home, no runtime.
import { disposableHome } from './fixtures/disposable-home.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

const root = disposableHome('harness-recovery-release-');
process.env.HARNESS_HOME = join(root, 'default');
const { CompanyContext } = await import('../src/company.ts');
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host, RESTART_RESUME, PAUSE_RESUME } = await import('../src/host.ts');
const { fixtureHostOwnership } = await import('../src/host-ownership.ts');
const { callTool, toolsFor } = await import('../src/tools.ts');
const { previewRelease, releaseHold, RELEASE_RISK } = await import('../src/recovery-release.ts');
const { holdRelease, serveTransport } = await import('../src/hold-release-cli.ts');
const { startWeb } = await import('../src/web.ts');
const { secondaryAllows } = await import('../src/web-companies.ts');
const { canonicalHomeKey } = await import('../src/company.ts');

let checks = 0, n = 0;
const opened: { h: InstanceType<typeof Harness>; hosts: InstanceType<typeof Host>[] }[] = [];
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
type F = ReturnType<typeof fixture>;

function fixture(maxConcurrent = 2) {
  const context = new CompanyContext(join(root, `home-${++n}`));
  const h = new Harness(new DB(context));
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'worker', title: 'Worker', reports_to: 'manager' });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  h.hire({ handle: 'deputy', kind: 'human', position: 'manager' });
  h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
  h.hire({ handle: 'lead', kind: 'agent', position: 'manager' });   // an agent with management rights
  h.hire({ handle: 'other', kind: 'agent', position: 'worker' });
  const host = new Host(h, { maxConcurrent, debounceMs: 0, log: () => {} });
  host['usageDue'] = Infinity;
  let runs = 0;
  host['runClaude'] = async () => { runs++; return {}; };
  host['runCodex'] = async () => { runs++; return {}; };
  const sid = h.queuePrompt(h.staff('agent').id, 'initial work');
  opened.push({ h, hosts: [host] });
  const id = (handle: string) => h.staff(handle).id;
  return { context, h, host, sid, id, runs: () => runs, own: () => fixtureHostOwnership(context) };
}
/** A crashed previous runtime: a running row with an active prompt, a follow-up, a conv and a claimed notice. */
function crashed(f: F) {
  f.h.db.run("UPDATE sessions SET status='running', active_prompt=?, prompt=?, prompt_convs=? WHERE id=?",
    JSON.stringify({ text: 'active before crash', convs: [7], wake: ['addressed'] }), 'follow-up while running', JSON.stringify([9]), f.sid);
  const event = f.h.emit({ type: 'test.input', entity: ['session', f.sid], actor: f.id('boss'), notify: [f.id('agent')], summary: 'claimed before crash' });
  f.h.takeNotices(f.id('agent'), f.sid);
  return event;
}
/** Held at start: missing proof (no previous owner record) holds the crashed row. maxConcurrent 0 keeps the release observable. */
function held(f: F) {
  const event = crashed(f);
  f.host['opts'].maxConcurrent = 0;
  f.host.start(f.own());
  assert.ok(f.h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', f.sid));
  return event;
}
const state = (f: F) => JSON.stringify([
  f.h.db.all('SELECT * FROM sessions ORDER BY id'), f.h.db.all('SELECT * FROM notices ORDER BY id'),
  f.h.db.all('SELECT * FROM events ORDER BY id'), f.h.db.all('SELECT * FROM host_recovery_holds ORDER BY session_id'),
  f.h.db.all('SELECT * FROM host_recovery_releases ORDER BY id')]);
const tool = (f: F, who: string, args: unknown) => JSON.parse(callTool({ h: f.h, staffId: f.id(who) }, 'host_hold_release', args));
const confirmFor = (p: any, extra: Record<string, unknown> = {}) =>
  ({ owner_nonce: p.hold.owner_nonce, token: p.token, method: 'checked', no_surviving_runtime_known: true, ...extra });
const stopAll = async (f: F) => { for (const x of opened.find(o => o.h === f.h)!.hosts) { x['stopping'] = true; clearInterval(x['timer']); } };

// Visible state: the worker card and session rows show the hold (never "working"), and the urgent notice names the session and agent.
{
  const f = fixture();
  held(f);
  const event = f.h.db.get<any>("SELECT * FROM events WHERE type='host.recovery_held'")!;
  assert.equal(event.entity_type, 'session'); assert.equal(event.entity_id, f.sid);
  assert.match(event.summary, new RegExp(`S-${f.sid}\\b.*@agent`));
  assert.match(event.summary, new RegExp(`harness hold-release S-${f.sid}`), 'the notice says how to release it');
  assert.ok(f.h.db.get("SELECT 1 FROM notices WHERE event_id=? AND staff_id=? AND urgent=1", event.id, f.id('boss')), 'urgent to managers');
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(f.h, { me: 'boss', port: 0, onListening }); });
  try {
    const st = await (await fetch(web.url + '/api/state')).json();
    const row = st.staff.find((x: any) => x.handle === 'agent');
    assert.equal(row.state, 'recovery_held', 'not shown as working although the row reads running');
    assert.equal(row.recovery_hold.session, `S-${f.sid}`);
    assert.equal(row.recovery_hold.proof, 'missing');
    const card = await (await fetch(web.url + '/api/staff/agent')).json();
    assert.equal(card.state, 'recovery_held');
    const srow = card.sessions.find((x: any) => x.id === `S-${f.sid}`);
    assert.equal(srow.recovery_hold.proof, 'missing');
    const single = await (await fetch(web.url + `/api/session/S-${f.sid}`)).json();
    assert.ok(JSON.stringify(single).includes('"recovery_hold":{'), 'single session view carries the hold');
  } finally { await web.close(); }
  await stopAll(f);
  ok('held session shows as held for recovery on the worker card and session rows; the urgent notice names S-n, @agent and the command');
}

// Authority: human managers only, through the owning Host. Agents (even managers), paused humans, other processes and stopping Hosts are refused.
{
  const f = fixture();
  held(f);
  const before = state(f);
  assert.ok(!toolsFor(f.h, f.id('agent')).some((t: any) => t.name === 'host_hold_release'), 'agents do not see the tool');
  assert.ok(!toolsFor(f.h, f.id('lead')).some((t: any) => t.name === 'host_hold_release'), 'managing agents do not see it');
  for (const who of ['agent', 'lead']) assert.throws(() => tool(f, who, { session: `S-${f.sid}` }), /human/i, who);
  assert.throws(() => releaseHold(f.h, f.id('lead'), f.sid, { owner_nonce: 'x', token: 'x', method: 'checked', no_surviving_runtime_known: true }),
    /active human with management rights/, 'the service itself refuses an agent');
  f.h.db.run("UPDATE staff SET status='paused' WHERE handle='deputy'");
  assert.throws(() => previewRelease(f.h, f.id('deputy'), f.sid), /active human with management rights/);
  // The CLI's own process: same DB, another Harness, no registered Host.
  const cli = new Harness(new DB(f.context));
  try {
    assert.throws(() => JSON.parse(callTool({ h: cli, staffId: cli.staff('boss').id }, 'host_hold_release', { session: `S-${f.sid}` })), /No Host owning this home runs in this process/);
    assert.throws(() => callTool({ h: cli, staffId: cli.staff('boss').id }, 'host_hold_release', {}), /No Host owning this home/);
  } finally { cli.db.raw.close(); }
  // Secondary company mounts: the route table refuses the tool before its handler.
  assert.equal(secondaryAllows('POST /api/tool/:name', 'host_hold_release', { session: `S-${f.sid}` }), false);
  assert.equal(state(f), before, 'refusals wrote nothing');
  // Shutdown begins: the Host unregisters before any of its stop work.
  const p = tool(f, 'boss', { session: `S-${f.sid}` });
  const stopping = f.host.stop();
  assert.throws(() => tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p) }), /No Host owning this home/);
  await stopping;
  assert.ok(f.h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', f.sid), 'hold kept');
  // Not yet started: refused as well.
  const g = fixture(); crashed(g);
  assert.throws(() => tool(g, 'boss', {}), /No Host owning this home/);
  ok('only an active human manager through the owning Host: agents, managing agents, paused humans, the CLI process, secondaries, stopped and unstarted Hosts refused');
}

// Preview and confirmation: the preview writes nothing; a missing or partial attestation is rejected by the schema.
{
  const f = fixture();
  held(f);
  const before = state(f);
  const list = tool(f, 'boss', {});
  assert.equal(list.company, f.h.context.id); assert.equal(list.home, canonicalHomeKey(f.context.home)); assert.equal(list.operator, '@boss');
  assert.deepEqual(list.holds.map((x: any) => [x.session, x.staff, x.kind, x.claims]), [[`S-${f.sid}`, '@agent', 'running', 1]]);
  const p = tool(f, 'boss', { session: `S-${f.sid}` });
  assert.equal(p.status, 'held'); assert.equal(p.kind, 'running'); assert.equal(p.unresolved_claims, 1);
  assert.equal(p.hold.proof, 'missing'); assert.match(p.token, /^[0-9a-f]{64}$/); assert.equal(p.risk, RELEASE_RISK);
  assert.equal(p.diagnostics.status, 'unverified', 'no reboot since a hold made just now');
  assert.match(p.diagnostics.scope, /this machine only/);
  assert.equal(p.can_release, true);
  assert.equal(state(f), before, 'list and preview write nothing');
  for (const bad of [{ ...confirmFor(p), no_surviving_runtime_known: false }, { owner_nonce: p.hold.owner_nonce, token: p.token, method: 'checked' },
    { ...confirmFor(p), method: 'guessed' }, { ...confirmFor(p), token: 'abc' }, { ...confirmFor(p), extra: 1 }])
    assert.throws(() => tool(f, 'boss', { session: `S-${f.sid}`, confirm: bad }), Error, JSON.stringify(bad));
  assert.throws(() => tool(f, 'boss', { confirm: confirmFor(p) }), /session/i, 'a confirmation needs its session');
  assert.equal(state(f), before, 'rejected confirmations wrote nothing');
  await stopAll(f);
  ok('list and preview are read-only and show company, home, operator, kind, claims, proof, diagnostics and risk; incomplete attestations are rejected');
}

// Diagnostics: a reboot after the hold labels it checked; a turn running here or a live previous Host refuses; stale holds refuse.
{
  const f = fixture();
  held(f);
  f.h.db.run("UPDATE host_recovery_holds SET held_at='2000-01-01T00:00:00.000Z' WHERE session_id=?", f.sid);
  let p = tool(f, 'boss', { session: `S-${f.sid}` });
  assert.equal(p.diagnostics.status, 'checked'); assert.equal(p.diagnostics.reboot.status, 'after_hold');
  assert.ok(p.diagnostics.notes.some((x: string) => /rebooted after the hold/.test(x)));
  // The token binds the exact hold as presented: a changed hold (here its time) is refused as stale.
  const stale = p;
  f.h.db.run("UPDATE host_recovery_holds SET held_at='2000-01-02T00:00:00.000Z' WHERE session_id=?", f.sid);
  const before = state(f);
  assert.throws(() => tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(stale) }), /not the one you confirmed/);
  assert.throws(() => tool(f, 'boss', { session: `S-${f.sid}`, confirm: { ...confirmFor(tool(f, 'boss', { session: `S-${f.sid}` })), owner_nonce: 'older-owner' } }), /not the one you confirmed/);
  assert.equal(state(f), before, 'stale confirmations changed nothing');
  // Known active here.
  f.host['running'].set(f.sid, {} as any);
  p = tool(f, 'boss', { session: `S-${f.sid}` });
  assert.equal(p.diagnostics.status, 'known_active'); assert.equal(p.can_release, false);
  assert.throws(() => tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p) }), /known to be active/);
  f.host['running'].delete(f.sid);
  // The previous Host's PID is in use: this process stands in for it.
  const started = new Date(Date.now() - process.uptime() * 1000).toISOString();
  f.h.db.run("UPDATE host_recovery_holds SET prior_pid=?, prior_pid_started_at=?, held_at=? WHERE session_id=?", process.pid, started, new Date().toISOString(), f.sid);
  p = tool(f, 'boss', { session: `S-${f.sid}` });
  if (process.platform === 'linux') {
    assert.equal(p.diagnostics.previous_host.status, 'running'); assert.equal(p.can_release, false);
    assert.throws(() => tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p) }), /known to be active/);
  } else {
    assert.equal(p.diagnostics.previous_host.status, 'pid_in_use_unverified'); assert.equal(p.diagnostics.status, 'unverified');
    assert.ok(p.diagnostics.notes.some((x: string) => /could not be checked/.test(x)));
  }
  f.h.db.run("UPDATE host_recovery_holds SET prior_pid=2147483000, prior_pid_started_at=NULL WHERE session_id=?", f.sid);
  assert.equal(tool(f, 'boss', { session: `S-${f.sid}` }).diagnostics.previous_host.status, 'not_running');
  assert.ok(f.h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', f.sid), 'every refusal kept the hold');
  await stopAll(f);
  ok(`diagnostics: reboot after hold = checked; running here = refused; previous pid ${process.platform === 'linux' ? 'with its start time = refused' : 'in use = unverified (no identity check here)'}; stale token or nonce refused`);
}

// Running-row release: one restart transformation, claims returned, audit event and release row, no dispatch; repeat is "already released".
{
  const f = fixture();
  const claim = held(f);
  const p = tool(f, 'boss', { session: `S-${f.sid}` });
  const r = tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p, { note: 'pid gone, checked task manager' }) });
  assert.equal(r.status, 'released'); assert.equal(r.by, '@boss'); assert.match(r.transition, /requeued the interrupted turn; 1 claim/);
  assert.deepEqual(r.attestation, { method: 'checked', no_surviving_runtime_known: true, note: 'pid gone, checked task manager', risk_disclosed: RELEASE_RISK, by: '@boss' });
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'queued'); assert.equal(s.active_prompt, null);
  assert.ok(s.prompt!.startsWith(RESTART_RESUME)); assert.match(s.prompt!, /active before crash[\s\S]*follow-up while running/);
  assert.equal(s.prompt!.split(RESTART_RESUME).length, 2, 'transformation applied once');
  assert.deepEqual(JSON.parse(s.prompt_convs!).sort(), [7, 9]);
  const wake = JSON.parse(s.prompt_wake ?? '[]');
  assert.ok(wake.includes('addressed') && wake.includes('restart_resume'), `the interrupted turn's wake causes are kept, plus restart_resume: ${s.prompt_wake}`);
  assert.equal(f.h.db.get<any>('SELECT claimed_session FROM notices WHERE event_id=? AND staff_id=?', claim, f.id('agent')).claimed_session, null);
  assert.equal(f.h.db.get<any>('SELECT COUNT(*) n FROM host_recovery_holds').n, 0);
  assert.equal(f.runs(), 0, 'release does not dispatch');
  const ev = f.h.db.get<any>("SELECT * FROM events WHERE type='host.recovery_released'")!;
  assert.equal(ev.entity_id, f.sid); assert.equal(ev.actor_id, f.id('boss')); assert.equal(r.event, ev.id);
  const payload = JSON.parse(ev.payload);
  assert.equal(payload.owner_nonce, p.hold.owner_nonce); assert.equal(payload.attestation.method, 'checked'); assert.equal(payload.diagnostics.status, 'unverified');
  assert.ok(f.h.db.get('SELECT 1 FROM notices WHERE event_id=? AND staff_id=?', ev.id, f.id('deputy')), 'other managers told');
  const after = state(f);
  const again = tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p) });
  assert.equal(again.status, 'already_released'); assert.equal(again.release, r.release);
  assert.equal(state(f), after, 'a repeat adds no event and changes nothing');
  const look = tool(f, 'boss', { session: `S-${f.sid}` });
  assert.equal(look.status, 'not_held'); assert.equal(look.last_release.release, r.release, 'inspectable after a lost acknowledgement');
  // A concurrent second release: calls are synchronous in the one owning process, so the second runs after the first commits and
  // finds its record; any other process has no authority (case 2). UNIQUE(session_id, owner_nonce) backs it in the schema.
  assert.equal(f.h.db.get<any>('SELECT COUNT(*) n FROM host_recovery_releases').n, 1);
  assert.throws(() => f.h.db.run("INSERT INTO host_recovery_releases (session_id, owner_nonce, hold_json, actor_id, released_at, attestation_json, diagnostics_json, transition) VALUES (?,?,'{}',?,'x','{}','{}','x')", f.sid, p.hold.owner_nonce, f.id('boss')), /UNIQUE/);
  // Now the freed capacity runs it once.
  f.host['opts'].maxConcurrent = 2; f.host.tick(); await Promise.all(f.host['tasks']);   // two slots: @lead may wake on the release notice
  assert.equal(f.h.session(f.sid).turns, 1, 'dispatched by the next tick, once');
  await f.host.stop();
  ok('running-row release requeues once with prompt, follow-up and convs, returns claims, audits, frees capacity without dispatch; repeat is already_released');
}

// Claim-only hold: only its claims return; the session's status and prompt stay. A pending broadcast is delivered after release.
{
  const f = fixture();
  const claim = f.h.emit({ type: 'test.input', entity: ['session', f.sid], actor: f.id('boss'), notify: [f.id('agent')], summary: 'claimed then left' });
  f.h.takeNotices(f.id('agent'), f.sid);
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", f.sid);
  f.host.start(f.own());
  f.h.broadcast({ by: f.id('boss'), message: 'Everyone, wake', recipients: ['@agent'], delivery: 'wake_all_idle' });
  f.host.tick();
  const pending = () => f.h.db.get<any>('SELECT n.* FROM notices n WHERE n.staff_id=? AND n.broadcast_pending=1', f.id('agent'));
  assert.ok(pending(), 'broadcast routing kept while held');
  const p = tool(f, 'boss', { session: `S-${f.sid}` });
  assert.equal(p.kind, 'claim-only'); assert.equal(p.session_status, 'idle');
  f.host['opts'].maxConcurrent = 0;
  const r = tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p, { method: 'rebooted' }) });
  assert.match(r.transition, /1 claim\(s\) returned to routing; session left idle/);
  assert.equal(f.h.session(f.sid).status, 'idle'); assert.equal(f.h.session(f.sid).prompt, null);
  assert.equal(f.h.db.get<any>('SELECT claimed_session FROM notices WHERE event_id=? AND staff_id=?', claim, f.id('agent')).claimed_session, null);
  assert.ok(pending(), 'release itself leaves the broadcast pending');
  f.host.tick();
  assert.equal(pending(), undefined);
  assert.equal(f.h.session(f.sid).status, 'queued', 'the released session wakes on normal routing');
  assert.match(f.h.session(f.sid).prompt ?? '', /claimed then left/, 'its returned claim is delivered');
  assert.ok(f.h.db.get("SELECT 1 FROM notices n JOIN events e ON e.id=n.event_id WHERE n.staff_id=? AND e.type='notice.broadcast' AND n.delivered_at IS NULL AND n.claimed_session IS NULL", f.id('agent')), 'the broadcast waits in the inbox for its next take, not lost');
  await stopAll(f);
  ok('claim-only release returns only claims, leaves the session idle; broadcast routing is kept while held and resolves normally after release');
}

// Pause: a paused agent's held turn requeues with the pause wording; a global Host pause keeps it queued.
{
  const f = fixture();
  held(f);
  f.h.db.run('UPDATE sessions SET pause_now=1 WHERE id=?', f.sid);
  f.h.db.run("UPDATE staff SET status='paused' WHERE handle='agent'");
  const p = tool(f, 'boss', { session: `S-${f.sid}` });
  tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p) });
  const s = f.h.session(f.sid);
  assert.equal(s.status, 'queued'); assert.equal(s.pause_now, 0); assert.ok(s.prompt!.startsWith(PAUSE_RESUME));
  f.host['opts'].maxConcurrent = 2; f.host.tick(); await Promise.all(f.host['tasks']);
  assert.equal(f.h.session(f.sid).turns, 0, 'a paused agent is not dispatched (the managing agent may wake on the release notice)');
  assert.equal(f.h.session(f.sid).status, 'queued');
  await stopAll(f);
  const g = fixture();
  held(g);
  callTool({ h: g.h, staffId: g.id('boss') }, 'host_pause', { paused: true });
  const q = tool(g, 'boss', { session: `S-${g.sid}` });
  tool(g, 'boss', { session: `S-${g.sid}`, confirm: confirmFor(q) });
  g.host['opts'].maxConcurrent = 2; g.host.tick(); await Promise.all(g.host['tasks']);
  assert.equal(g.runs(), 0, 'nothing runs under a Host pause'); assert.equal(g.h.session(g.sid).status, 'queued', 'host pause keeps it queued');
  await stopAll(g);
  ok('release keeps pause semantics: pause wording for a pausing turn, no dispatch while the agent or the Host is paused');
}

// Account exhaustion: a released turn on a person's own exhausted account|model pair keeps its pair and waits at dispatch like
// any queued session; a refreshed reading below the limit lets it run once.
{
  const f = fixture();
  const fresh = (pct: number) => ({ ok: true, checked_at: new Date().toISOString(), models: [{ id: 'claude-opus-5-5' }], default_model: 'claude-opus-5-5',
    windows: [{ label: 'Weekly', key: 'claude:seven_day', used_pct: pct, duration_ms: 7 * 86400_000, resets_at: new Date(Date.now() + 86400_000).toISOString() }] });
  const acct = f.h.defineAccount({ name: 'own', provider: 'claude' }); f.h.setAccountUsage(acct.id, fresh(20) as any);
  const pinned = f.h.hire({ handle: 'pinned', kind: 'agent', position: 'worker', account: 'own', model: 'claude-opus-5-5' });
  const sid = f.h.queuePrompt(pinned.id, 'pinned work');
  assert.equal(f.h.switchState(f.h.session(sid)).explicit, true);
  f.h.db.run("UPDATE sessions SET status='running', active_prompt=?, prompt=NULL WHERE id=?", JSON.stringify({ text: 'pinned before crash', convs: [] }), sid);
  f.h.db.run("UPDATE sessions SET status='idle', prompt=NULL WHERE id=?", f.sid);
  f.host['opts'].maxConcurrent = 0;
  f.host.start(f.own());
  assert.ok(f.h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', sid));
  f.h.setAccountUsage(acct.id, fresh(100) as any);
  const p = tool(f, 'boss', { session: `S-${sid}` });
  assert.equal(tool(f, 'boss', { session: `S-${sid}`, confirm: confirmFor(p) }).status, 'released');
  const s = f.h.session(sid);
  assert.equal(s.status, 'queued'); assert.equal(s.account_id, acct.id); assert.equal(s.model, 'claude-opus-5-5');
  assert.equal(f.h.switchState(s).explicit, true, 'release keeps the explicit pair');
  const provider: number[] = [];   // every provider call, by session
  f.host['runClaude'] = async (t: any) => { provider.push(t.s.id); return {}; };
  f.host['runCodex'] = async (t: any) => { provider.push(t.s.id); return {}; };
  f.host['opts'].maxConcurrent = 3; f.host.tick(); await Promise.all(f.host['tasks']); f.host.tick(); await Promise.all(f.host['tasks']);
  assert.ok(!provider.includes(sid), 'no provider call into the known-exhausted pair');
  assert.equal(f.h.session(sid).status, 'queued'); assert.equal(f.h.session(sid).turns, 0);
  assert.equal(JSON.parse(f.h.account(acct.id).usage_json!).paused_until, undefined, 'the wait pauses nothing');
  f.h.setAccountUsage(acct.id, fresh(40) as any); f.host.tick(); await Promise.all(f.host['tasks']);
  assert.equal(provider.filter(id => id === sid).length, 1, 'ordinary eligibility resumes once the window clears: one provider call');
  assert.equal(f.h.session(sid).turns, 1);
  await stopAll(f);
  ok('a released turn on its own exhausted pair keeps the pair, waits at dispatch without pausing the account, and runs once after a reset');
}

// Rollback: a failure inside the release transaction leaves the hold, row, claims, events and releases exactly as they were.
{
  const f = fixture();
  held(f);
  const p = tool(f, 'boss', { session: `S-${f.sid}` });
  const before = state(f);
  const emit = f.h.emit.bind(f.h);
  f.h.emit = ((e: any) => { if (e.type === 'host.recovery_released') throw new Error('disk full'); return emit(e); }) as typeof f.h.emit;
  assert.throws(() => tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p) }), /disk full/);
  f.h.emit = emit;
  assert.equal(state(f), before, 'nothing committed');
  assert.equal(tool(f, 'boss', { session: `S-${f.sid}`, confirm: confirmFor(p) }).status, 'released', 'the same confirmation works once the fault clears');
  await stopAll(f);
  ok('a failure mid-release rolls everything back; the unchanged confirmation then succeeds');
}

// The terminal entry point, end to end against the owning Serve on loopback: home check, interactive confirmation, release.
{
  const f = fixture();
  held(f);
  let web!: ReturnType<typeof startWeb>;
  await new Promise<void>(onListening => { web = startWeb(f.h, { me: 'boss', port: 0, onListening }); });
  try {
    const transport = serveTransport(Number(new URL(web.url).port));
    const local = { localHome: canonicalHomeKey(f.context.home), localCompany: f.h.context.id };
    const out: string[] = [];
    const say = (x: string) => out.push(x);
    const answers = (...xs: string[]) => async () => xs.shift() ?? '';
    assert.equal(await holdRelease({ ...local, transport, out: say }), 'listed');
    assert.match(out.join('\n'), new RegExp(`S-${f.sid}\\s+@agent running`));
    await assert.rejects(holdRelease({ ...local, localHome: 'elsewhere', session: `S-${f.sid}`, transport, out: say }), /owns another home/);
    await assert.rejects(holdRelease({ ...local, session: `S-${f.sid}`, transport, out: say }), /interactive terminal/);
    assert.equal(await holdRelease({ ...local, session: `S-${f.sid}`, transport, out: say, prompt: answers('release S-999') }), 'cancelled');
    assert.equal(await holdRelease({ ...local, session: `S-${f.sid}`, transport, out: say, prompt: answers(`release S-${f.sid}`, 'maybe') }), 'cancelled');
    assert.ok(f.h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', f.sid), 'cancelled paths changed nothing');
    out.length = 0;
    assert.equal(await holdRelease({ ...local, session: `S-${f.sid}`, transport, out: say, prompt: answers(`release S-${f.sid}`, 'checked', 'ok') }), 'released');
    const text = out.join('\n');
    assert.match(text, /Risk: Releasing assumes/); assert.match(text, /Acting as the Serve operator @boss/); assert.match(text, /Released S-\d+: requeued/);
    assert.equal(f.h.session(f.sid).status, 'queued');
    assert.equal(await holdRelease({ ...local, session: `S-${f.sid}`, transport, out: say }), 'not_held');
    await assert.rejects(holdRelease({ ...local, session: 'S-1', transport: serveTransport(1), out: say }), /No Serve answered/);
  } finally { await web.close(); }
  await stopAll(f);
  ok('harness hold-release: refuses another home and a non-interactive terminal, cancels on a wrong phrase or method, releases through the Serve');
}

for (const { h, hosts } of opened) { for (const x of hosts) { x['stopping'] = true; clearInterval(x['timer']); } await Promise.all(hosts.flatMap(x => [...x['tasks']])); try { h.db.raw.close(); } catch {} }
rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(`all ${checks} recovery release checks passed`);

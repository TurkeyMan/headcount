import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, parentPort } from 'node:worker_threads';

const dir = mkdtempSync(join(tmpdir(), 'harness-selection-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { Host } = await import('../src/host.ts');
const { selectWorker } = await import('../src/worker-selection.ts');
const { startWeb } = await import('../src/web.ts');
if (process.argv[2] === '--spawn') {
  const h = new Harness(new DB(process.argv[3]));
  parentPort!.postMessage('ready');
  await new Promise(resolve => parentPort!.once('message', resolve));
  h.spawnWorker({ by: h.staff('boss').id, position: 'worker', brief: 'Concurrent allocation' });
  h.db.raw.close(); rmSync(dir, { recursive: true, force: true }); process.exit(0);
}
const path = join(dir, 'test.db'), h = new Harness(new DB(path));
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
const boss = h.staff('boss').id;
const model = 'gpt-6.1-sol', opus = 'claude-opus-5-5';
const reset = new Date(Date.now() + 3600_000).toISOString();
function usage(pct: number, id = model, extra: object = {}) {
  return { ok: true, checked_at: new Date().toISOString(), models: [{ id }], default_model: id,
    windows: [{ label: '5-hour', key: 'five-hour', used_pct: pct, duration_ms: 300 * 60_000, resets_at: reset },
      { label: 'Weekly', key: id === opus ? 'claude:seven_day' : 'codex:codex:secondary:10080', used_pct: pct, duration_ms: 7 * 86400_000, resets_at: reset }], ...extra };
}
function reading(name: string, pct: number, provider: 'codex' | 'claude' = 'codex') {
  const a = h.defineAccount({ name, provider }); h.setAccountUsage(a.id, usage(pct, provider === 'codex' ? model : opus)); return h.account(a.id);
}
const a = reading('a', 20), b = reading('b', 60), c = reading('c', 40, 'claude');
const select = (accounts = [h.account(a.id), h.account(b.id)], models = [model]) => selectWorker(models, accounts, new Map());
assert.equal(select().choice?.account.id, a.id);
assert.equal(select([b, c], [model, opus]).choice?.account.id, c.id);
assert.equal(select([a], [opus]).choice, undefined);
assert.equal(select([a], ['gpt-does-not-exist']).choice, undefined);
const withUsage = (json: any) => ({ ...a, usage_json: JSON.stringify(json) });
assert.equal(select([withUsage(usage(100))]).choice, undefined);
assert.equal(select([withUsage(usage(20, model, { paused_until: reset }))]).choice, undefined);
for (const raw of [null, '{invalid', JSON.stringify(usage(20, model, { checked_at: '2001-01-01' })),
  JSON.stringify(usage(20, model, { ok: false })), JSON.stringify(usage(20, model, { windows: [] })),
  JSON.stringify(usage(20, model, { windows: [{ used_pct: null }] })),
  JSON.stringify(usage(20, model, { windows: [{ used_pct: -1, duration_ms: 300 }] }))]) {
  const choice = select([{ ...a, usage_json: raw }]);
  assert.equal(choice.choice?.quota, 'unknown'); assert.match(choice.reason, /Usage unknown/);
  assert.equal(choice.choice?.used_pct, null);
}
assert.equal(select([withUsage(usage(100, model, { checked_at: '2001-01-01' }))]).choice, undefined, 'stale exhaustion is not treated as free quota');
assert.equal(select([withUsage(usage(20, model, { models: [] }))]).choice?.compatibility, 'unknown');
const otherWindow = withUsage(usage(1, model, { windows: [{ used_pct: 1, duration_ms: 10080 * 60_000, resets_at: reset }] }));
assert.equal(select([otherWindow]).choice?.quota, 'unknown', 'unidentified weekly windows remain unknown');
assert.equal(select([otherWindow, b]).choice?.account.id, b.id, 'known weekly pace beats unknown fallback');
const early = withUsage(usage(60, model, { windows: [{ key: 'codex:codex:secondary:10080', used_pct: 60, duration_ms: 7 * 86400_000, resets_at: new Date(Date.now() + 60_000).toISOString() }] }));
assert.equal(select([early, b]).choice?.account.id, a.id, 'reset breaks equal utilization ties');
assert.equal(selectWorker([model], [a, { ...b, usage_json: a.usage_json }], new Map([[a.id, 2]])).choice?.account.id, b.id);
console.log('PASS quota eligibility, compatibility, freshness, exhaustion, comparison and deterministic ties');

h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', worker_models: [model, opus] });
h.definePosition({ slug: 'manager', worker_model_pairs: [{ account_id: b.id, model }] });
assert.throws(() => h.definePosition({ slug: 'worker', account: 'a' }), /Clear the fixed/);
assert.throws(() => h.definePosition({ slug: 'worker', worker_models: ['  '] }), /nonempty/);
assert.equal(h.position('worker').worker_models, JSON.stringify([model, opus]));
h.definePosition({ slug: 'worker', title: 'Updated' });
assert.equal(h.position('worker').worker_models, JSON.stringify([model, opus]), 'unrelated edit preserves list');
const first = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work' });
const worker = h.staff(first.worker.slice(1)), sid = Number(first.session.slice(2));
assert.equal(worker.account_id, null); assert.equal(worker.model, null);
assert.equal(h.session(sid).account_id, a.id); assert.equal(h.session(sid).runtime, 'codex');
assert.equal(first.selection.model, model); assert.match(first.selection.reason, /Weekly cycle pace/);
assert.equal(typeof first.selection.pace, 'number'); assert.equal(first.selection.weekly.length, 1);
assert.equal(h.db.get<any>(`SELECT COUNT(*) n FROM events WHERE type='session.selected' AND entity_id=?`, sid).n, 1);
h.definePosition({ slug: 'worker', worker_models: [opus] });
assert.equal(h.queuePrompt(worker.id, 'More work'), sid); assert.equal(h.session(sid).model, model, 'existing session stays pinned');
assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model }), /requested account or model/);
// C-694: an explicit account|model is one atomic choice, used as chosen even outside the role's list.
const outside = h.spawnWorker({ by: boss, position: 'worker', brief: 'Outside role list', model, account: 'b' });
const outsideSession = h.session(Number(outside.session.slice(2)));
assert.equal(outsideSession.account_id, b.id); assert.equal(outsideSession.model, model); assert.equal(outsideSession.runtime, b.provider);
assert.equal(outside.selection.explicit, true); assert.match(outside.selection.reason, /chosen explicitly/);
const explicit = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model: opus, account: 'c' });
assert.equal(h.staff(explicit.worker.slice(1)).account_id, c.id);
assert.equal(explicit.selection.account_id, c.id, 'explicit account|model is pinned');
const constrained = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model: opus });
assert.equal(constrained.selection.model, opus); assert.equal(constrained.selection.runtime, 'claude');
// New-session selection is shared by independently hired/revived reviewers as well as worker_spawn.
h.hire({ handle: 'reviewer', kind: 'agent', position: 'worker' });
const reviewSession = h.queuePrompt(h.staff('reviewer').id, 'Review');
assert.equal(h.session(reviewSession).model, opus);
// Host initialization must preserve an allocated pair even when staff/role defaults change.
const host = new Host(h, { log: () => {} });
h.definePosition({ slug: 'worker', worker_models: [] }); h.definePosition({ slug: 'worker', account: 'c', model: opus });
let ran: any;
host['runCodex'] = async (turn: any) => { ran = turn; return {}; };
await host.runTurn(sid);
assert.equal(ran.account.id, a.id); assert.equal(ran.s.model, model); assert.equal(ran.s.runtime, 'codex');
h.definePosition({ slug: 'worker', account: '', model: '', worker_models: [model] });
h.setAccountUsage(a.id, usage(100)); h.setAccountUsage(b.id, usage(100));
// Default Codex profile reports a known incompatibility, rather than an unknown eligible fallback.
h.setAccountUsage(h.account('codex').id, usage(20, 'gpt-other'));
const before = h.db.get<any>('SELECT COUNT(*) n FROM staff').n;
assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'No quota' }), /No eligible/);
assert.equal(h.db.get<any>('SELECT COUNT(*) n FROM staff').n, before, 'allocation failure rolls back worker creation');
// C-694: the read-only preview says the same, and an explicit pair is still used on an exhausted account (it waits there).
assert.equal(h.roleSelection(h.position('worker')).choice, undefined);
assert.equal(h.db.get<any>('SELECT COUNT(*) n FROM staff').n, before, 'preview creates nothing');
const exhaustedPin = h.spawnWorker({ by: boss, position: 'worker', brief: 'Pinned on exhausted', model, account: 'a' });
assert.equal(h.session(Number(exhaustedPin.session.slice(2))).account_id, a.id, 'explicit pair ignores exhaustion');
h.hire({ handle: 'pinned-hire', kind: 'agent', position: 'worker' }); h.setStaff('pinned-hire', { account: 'b', model });
const pinnedHire = h.session(h.queuePrompt(h.staff('pinned-hire').id, 'Work'));
assert.equal(pinnedHire.account_id, b.id); assert.equal(pinnedHire.model, model);
console.log('PASS role config, explicit overrides, session pinning, reviewer boundary, exhaustion rollback and actual host initialization');
// T-7 composition: an explicit queued switch applies after T-1's creation choice,
// and a later turn without an SDK thread uses its token rather than re-resolving defaults.
h.setAccountUsage(a.id, usage(20)); h.setAccountUsage(b.id, usage(60));
const switching = h.spawnWorker({ by: boss, position: 'worker', brief: 'Pinned, then explicitly switched' });
const switchingId = Number(switching.session.slice(2));
assert.equal(h.session(switchingId).account_id, a.id);
h.requestSwitch(boss, switchingId, { account: 'c', model: opus });
let dispatched: any;
host['runClaude'] = async (turn: any) => { dispatched = turn; return {}; };
await host.runTurn(switchingId);
assert.equal(dispatched.account.id, c.id); assert.equal(dispatched.s.model, opus);
assert.equal(h.session(switchingId).runtime, 'claude');
assert.ok(h.db.get<any>('SELECT token FROM sessions WHERE id=?', switchingId).token);
assert.equal(h.session(switchingId).sdk_session_id, null, 'scripted runtime deliberately has no SDK thread');
h.setStaff(switching.worker.slice(1), { account: 'a', model });
h.queuePrompt(h.staff(switching.worker.slice(1)).id, 'Resume without a native ID');
await host.runTurn(switchingId);
assert.equal(dispatched.account.id, c.id); assert.equal(dispatched.s.model, opus, 'token-first resume preserves explicit switch');
console.log('PASS combined T-1/T-7 pinned first turn, explicit queued switch and no-SDK token resume');


// Disposable old-schema copy, reopened twice: nullable migration preserves data and is idempotent.
h.db.raw.close(); cpSync(path, join(dir, 'legacy.db'));
const legacy = new DB(join(dir, 'legacy.db'));
legacy.raw.exec('ALTER TABLE positions DROP COLUMN worker_models; ALTER TABLE positions DROP COLUMN worker_model_pairs'); legacy.raw.close();
for (let i = 0; i < 2; i++) {
  const migrated = new DB(join(dir, 'legacy.db'));
  assert.equal(migrated.get<any>(`SELECT worker_models FROM positions WHERE slug='worker'`).worker_models, null);
  assert.equal(migrated.all<any>('PRAGMA table_info(positions)').filter(c => c.name === 'worker_models').length, 1);
  assert.equal(migrated.get<any>(`SELECT worker_model_pairs FROM positions WHERE slug='worker'`).worker_model_pairs, null);
  assert.equal(migrated.all<any>('PRAGMA table_info(positions)').filter(c => c.name === 'worker_model_pairs').length, 1);
  migrated.raw.close();
}
const concurrent = new Harness(new DB(path));
// Equal observations make reservations visible in the live-session tie-break across processes.
concurrent.db.run(`UPDATE sessions SET status='done'`);
concurrent.setAccountUsage(a.id, usage(20)); concurrent.setAccountUsage(b.id, usage(20));
concurrent.db.raw.close();
// Open/migrate connections sequentially: DB constructor has a preexisting WAL/DDL lock race.
// The barrier then starts allocation concurrently on the four independent, already-open connections.
const allocators: Worker[] = [];
for (let i = 0; i < 4; i++) {
  const worker = new Worker(import.meta.filename, { argv: ['--spawn', path] });
  allocators.push(worker);
  await new Promise<void>((resolve, reject) => { worker.once('message', () => resolve()); worker.once('error', reject); });
}
await Promise.all(allocators.map(worker => new Promise<void>((resolve, reject) => {
  worker.once('error', reject); worker.once('exit', code => code === 0 ? resolve() : reject(new Error(`worker exit ${code}`)));
  worker.postMessage('allocate');
})));
const verify = new Harness(new DB(path));
const counts = verify.db.all<any>(`SELECT account_id, COUNT(*) n FROM sessions WHERE status='queued' GROUP BY account_id ORDER BY account_id`);
assert.deepEqual(counts.map(x => [x.account_id, x.n]), [[a.id, 2], [b.id, 2]]);
assert.throws(() => verify.deleteAccount('b'), /FOREIGN KEY/, 'allocated session keeps the existing account deletion constraint');
const disposable = verify.defineAccount({ name: 'disposable', provider: 'codex' });
verify.setAccountUsage(disposable.id, usage(1)); verify.deleteAccount('disposable');
assert.equal(selectWorker([model], verify.accounts(), new Map()).choice?.account.id, a.id, 'deleted profiles are not candidates');
assert.equal(verify.session(sid).account_id, a.id);
// The legacy model-only list still stores model IDs.
assert.deepEqual(JSON.parse(verify.position('worker').worker_models!), [model]);
verify.defineAccount({ name: 'disposable', provider: 'claude' });
assert.equal(selectWorker([model], [verify.account('disposable')], new Map()).choice, undefined, 'replacement provider is evaluated afresh');
console.log('PASS idempotent copied-schema migration, four concurrent allocations and account deletion/recreation');

const port = 20000 + Math.floor(Math.random() * 20000);
const server = startWeb(verify, { me: 'boss', port });
const base = `http://localhost:${port}/api`;
const callTool = async (name: string, args: object) => (await fetch(base + '/tool/' + name, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
})).json();
const saveRole = (args: object) => callTool('position_define', args);
const exact = { slug: 'exact', title: 'Exact choices', kind: 'worker', account: 'c', model: opus };
const pair = { account_id: b.id, model };
assert.equal((await saveRole({ ...exact, worker_model_pairs: [pair, pair] })).ok, true);
assert.match((await saveRole({ slug: 'exact', worker_model_pairs: [{ ...pair, model: 'gpt-invalid' }] })).error, /not listed/);
assert.match((await saveRole({ slug: 'exact', worker_model_pairs: [{ ...pair, account_id: 999999 }] })).error, /No such account/);
assert.equal((await saveRole({ slug: 'manager', worker_model_pairs: [pair] })).ok, true);
verify.setAccountUsage(a.id, usage(1)); verify.setAccountUsage(b.id, usage(70));
const exactWorker = verify.spawnWorker({ by: boss, position: 'exact', brief: 'Exact account', model });
assert.equal(exactWorker.selection.account_id, b.id, 'same model on an unlisted account is ineligible even at better pace');
assert.equal(verify.spawnWorker({ by: boss, position: 'exact', brief: 'Legacy role model is an ordinary entry', model: opus }).selection.account_id, c.id);
assert.throws(() => verify.spawnWorker({ by: boss, position: 'exact', brief: 'Unlisted account', account: 'a' }), /No eligible/);
verify.setAccountUsage(b.id, usage(100));
assert.throws(() => verify.spawnWorker({ by: boss, position: 'exact', brief: 'Held exact choice', model }), /No eligible/);

const removed = verify.defineAccount({ name: 'recreated', provider: 'codex' });
verify.setAccountUsage(removed.id, usage(1));
const removedPair = { account_id: removed.id, model };
verify.definePosition({ slug: 'stale', title: 'Stale choice', kind: 'worker', worker_model_pairs: [removedPair] });
verify.deleteAccount(removed.name);
const replacement = verify.defineAccount({ name: removed.name, provider: 'codex' });
verify.setAccountUsage(replacement.id, usage(80));
assert.notEqual(replacement.id, removed.id);
assert.equal((await saveRole({ slug: 'stale', title: 'Unrelated edit', worker_model_pairs: [removedPair] })).ok, true);
assert.throws(() => verify.spawnWorker({ by: boss, position: 'stale', brief: 'Deleted exact choice' }), /No eligible/);

const positions: any[] = await (await fetch(base + '/positions')).json();
assert.deepEqual(positions.find(p => p.slug === 'worker').worker_models, [model]);
assert.deepEqual(positions.find(p => p.slug === 'exact').worker_model_pairs, [{ ...pair, account: 'b' }]);
assert.equal((await saveRole({ slug: 'exact', worker_model_pairs: [], account: '', model: '' })).ok, true);
assert.equal(verify.position('exact').worker_model_pairs, '[]');
verify.defineAccount({ name: 'a', default_model: 'gpt-role-default' });
verify.setAccountUsage(a.id, usage(1, model, { models: [{ id: model }, { id: 'gpt-role-default' }] }));
const autoWorker = verify.spawnWorker({ by: boss, position: 'exact', brief: 'Use eligible account defaults' });
assert.equal(autoWorker.selection.account_id, a.id);
assert.equal(autoWorker.selection.model, 'gpt-role-default');
verify.defineAccount({ name: 'a', note: 'Preserves registered model' });
assert.equal(verify.account('a').default_model, 'gpt-role-default');
verify.setAccountUsage(a.id, usage(0, model, { ok: false, error: 'Not signed in' }));
const withoutA = verify.spawnWorker({ by: boss, position: 'exact', brief: 'Exclude signed-out and exhausted accounts' });
assert.notEqual(withoutA.selection.account_id, a.id);
assert.notEqual(withoutA.selection.account_id, b.id);
assert.ok(withoutA.selection.excluded.some((item: any) => item.account === 'a' && /signed in/.test(item.reason)));
assert.ok(withoutA.selection.excluded.some((item: any) => item.account === 'b' && /exhausted/.test(item.reason)));
verify.defineAccount({ name: 'a', default_model: '' });
assert.equal(verify.account('a').default_model, null);
verify.setAccountUsage(a.id, usage(1));
verify.definePosition({ slug: 'standing-options', title: 'Standing options', worker_model_pairs: [{ account_id: b.id, model }, { account_id: a.id, model }] });
const standingAgent = verify.hire({ handle: 'standing-agent', kind: 'agent', position: 'standing-options' });
const standingSession = verify.session(verify.queuePrompt(standingAgent.id, 'Start on a standing role'));
assert.equal(standingSession.account_id, a.id, 'standing roles exclude the exhausted account and pin the eligible pair');
verify.definePosition({ slug: 'legacy-account', title: 'Legacy account only', account: 'a', kind: 'worker' });
const legacyAccount = verify.position('legacy-account');
const accountOnly = verify.roleModelChoices(legacyAccount).pairs[0];
assert.equal(accountOnly.account_id, a.id);
assert.equal(accountOnly.model, '');
assert.equal((await saveRole({ slug: 'legacy-account', account: '', model: '', worker_model_pairs: [accountOnly] })).ok, true);
verify.defineAccount({ name: 'a', default_model: 'gpt-role-default' });
verify.setAccountUsage(a.id, usage(1, model, { models: [{ id: model }, { id: 'gpt-role-default' }] }));
assert.equal(verify.spawnWorker({ by: boss, position: 'legacy-account', brief: 'Use configured account default' }).selection.model, 'gpt-role-default');
verify.defineAccount({ name: 'a', default_model: '' });
verify.setAccountUsage(a.id, usage(1));
assert.equal(verify.session(Number(exactWorker.session.slice(2))).account_id, b.id, 'existing session stays pinned after clearing');
console.log('PASS role API, standing options, empty list, account defaults, unavailable accounts and deleted account identity');
const detail: any = await (await fetch(base + '/staff/' + worker.handle)).json();
assert.equal(detail.sessions.find((s: any) => s.id === first.session).selection.model, model);
assert.equal(detail.sessions.find((s: any) => s.id === first.session).account, 'a');
const liveRow: any = await (await fetch(base + '/session/' + first.session)).json();
assert.equal(liveRow.selection.model, model, 'fresh session endpoint retains creation choice');
assert.equal(liveRow.account, 'a');
assert.ok('cache' in liveRow && 'resumable' in liveRow && 'switching' in liveRow, 'T-78/T-7 session metadata is preserved');

// Compile the actual browser module to catch syntax errors in the edited form/session rendering.
const html = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
const js = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)![1];
new Function(js.replace(/^import .*$/gm, ''));
// Execute the actual picker function with small DOM stand-ins to verify preview text/state.
const pickerSource = js.slice(js.indexOf('async function runtimePicker('), js.indexOf('// ── accounts ──', js.indexOf('async function runtimePicker(')));
function node(tag: string, attrs: any = {}, ...children: any[]): any {
  const n: any = { tag, ...attrs, children: children.flat(), listeners: {}, value: attrs.value ?? '',
    addEventListener(k: string, fn: any) { this.listeners[k] = fn; },
    append(...items: any[]) { this.children.push(...items.flat()); },
    replaceChildren(...items: any[]) {
      this.children = items.map(item => Array.isArray(item) ? String(item) : item);
      if (this.tag === 'select') this.value = this.children[0]?.value ?? '';
    },
    get options() { return this.children.filter((child: any) => child?.tag === 'option'); },
    focus() {} };
  if (tag === 'select') n.value = (n.children.find((x: any) => x.selected) ?? n.children[0])?.value ?? '';
  return n;
}
const picker = new Function('api', 'el', pickerSource + '; return runtimePicker;')(
  async () => ({ accounts: [verify.accountView(verify.account('a')), verify.accountView(verify.account('claude'))] }), node);
const fallback = { account: 'claude', model: null, account_source: 'default', model_source: 'default' };
const auto = await picker('', '', fallback, [model, opus]);
assert.match(auto.account.children[0].children[0], /Automatic/);
assert.match(auto.says.textContent, /Account and model selected at worker creation/);
assert.doesNotMatch(auto.says.textContent, /Will run in/);
auto.model.children[0].value = model; auto.model.children[0].listeners.input();
assert.match(auto.says.textContent, /Account selected at worker creation for gpt-6.1-sol/);
assert.doesNotMatch(auto.says.textContent, /Will run in/);
auto.account.value = 'a'; auto.account.listeners.change();
assert.match(auto.says.textContent, /Will run in Codex on a/);
auto.account.value = ''; auto.account.listeners.change();
assert.match(auto.says.textContent, /Account and model selected at worker creation/);
const fixed = await picker('', '', fallback);
assert.match(fixed.says.textContent, /Will run in Claude Code on claude/);
fixed.setConfiguration([model], fallback); assert.match(fixed.says.textContent, /Account and model selected at worker creation/);
fixed.setConfiguration([], fallback); assert.match(fixed.says.textContent, /Will run in Claude Code on claude/);
console.log('PASS actual picker automatic, model-only, explicit-account and unchanged fixed preview states');

const editorSource = js.slice(js.indexOf('function roleRuntimeEditor('), js.indexOf('async function viewRoles('));
const editor = new Function('el', editorSource + '; return roleRuntimeEditor;')(node);
const { element, settings } = editor({ role_model_choices: { pairs: [{ account_id: c.id, account: 'c', model: opus }], models: [model] } },
  [verify.accountView(verify.account('a')), verify.accountView(verify.account('b')), verify.accountView(verify.account('c'))]);
const [box, remove] = element.children[1].children, [chooser, add] = element.children[2].children;
function modelPicker(panel: any, label: string) {
  return findNode(panel, n => n.tag === 'select' && n.options.some((option: any) => option.children[0] === label));
}
function addModel(panel: any, button: any, label: string) {
  const picker = modelPicker(panel, label);
  picker.value = picker.options.find((option: any) => option.children[0] === label).value;
  picker.listeners.change();
  button.listeners.click();
}
assert.deepEqual(box.options.map((option: any) => option.children[0]), [`c - ${opus}`, `Any compatible account - ${model}`]);
assert.equal(remove.disabled, true);
assert.equal(modelPicker(chooser, `b - ${model}`), undefined);
box.selectedIndex = 1; box.listeners.change(); remove.listeners.click();
addModel(chooser, add, `b - ${model}`);
assert.deepEqual(settings(), { worker_models: [], worker_model_pairs: [{ account_id: c.id, model: opus }, pair], account: '', model: '' });
assert.equal(modelPicker(chooser, `b - ${model}`), undefined);
remove.listeners.click();
assert.deepEqual(settings(), { worker_models: [], worker_model_pairs: [{ account_id: c.id, model: opus }], account: '', model: '' });
console.log('PASS one Roles list, add/remove, deduplication and editable legacy choices');

// Drive the actual Roles view and its Save action against the HTTP API through DOM stand-ins.
const roleSource = js.slice(js.indexOf('function roleRuntimeEditor('), js.indexOf('// ── inbox ──', js.indexOf('async function viewRoles(')));
const managementSource = js.slice(js.indexOf('function managementCalls('), js.indexOf('// D36: only an explicitly injected identity'));
const formHelpers = js.slice(js.indexOf('function act('), js.indexOf('// ── state, sidebar, routing ──'));
const main = node('main', {});
const read = async (path: string) => (await fetch(base + '/' + path)).json();
let spawned: any;
const viewRoles = new Function('api', 'tool', 'el', 'main', 'refresh', 'route', 'list', 'location',
  'const companyBinding = undefined, routeEpoch = 0;\n' + managementSource + pickerSource + formHelpers + roleSource + '; return viewRoles;')(
    read, async (name: string, args: object) => {
      const result = await callTool(name, args);
      if (!result.ok) throw Error(result.error);
      if (name === 'worker_spawn') spawned = result.result;
      return result.result;
    }, node, main, () => {}, () => {}, () => [], {});
function findNode(root: any, matches: (candidate: any) => boolean): any {
  if (matches(root)) return root;
  for (const child of root.children ?? []) {
    if (!child) continue;
    const match = findNode(child, matches);
    if (match) return match;
  }
}
function currentForm() {
  const editorRoot = findNode(main, n => n.children?.[0]?.for === 'role-model-list');
  const [list, minus] = editorRoot.children[1].children;
  const [picker, plus] = editorRoot.children[2].children;
  const save = findNode(main, n => n.tag === 'button' && n.children[0] === 'Save');
  return {
    entries: () => list.options.map((option: any) => option.children[0]),
    add: (label: string) => addModel(picker, plus, label),
    removeFirst() {
      list.selectedIndex = 0;
      list.listeners.change();
      minus.listeners.click();
    },
    save: () => save.onclick(),
  };
}

const exactRole = async () => (await read('positions')).find((p: any) => p.slug === 'exact');
async function spawnFromOpenForm(expectedAccount: string, expectedModel: string) {
  const brief = findNode(main, n => n.placeholder?.startsWith('What this worker should do'));
  brief.value = 'Check the saved role runtime';
  spawned = undefined;
  await findNode(main, n => n.tag === 'button' && n.children[0] === 'Spawn').onclick();
  assert.ok(spawned?.session, 'actual Spawn action queued a session');

  const session = verify.session(Number(spawned.session.slice(2)));
  assert.equal(verify.account(session.account_id!).name, expectedAccount);
  assert.equal(session.model, expectedModel);
}
verify.definePosition({ slug: 'exact', account: 'c', model: opus });
await viewRoles('exact');
const form = currentForm();
assert.deepEqual(form.entries(), [`c - ${opus}`]);
form.add(`a - ${model}`);
await form.save();
assert.deepEqual((await exactRole()).worker_model_pairs, [{ account_id: c.id, account: 'c', model: opus }, { account_id: a.id, account: 'a', model }]);
assert.equal((await exactRole()).account, '');
assert.equal((await exactRole()).model, '');
await spawnFromOpenForm('a', model);
form.removeFirst();
form.removeFirst();
await form.save();
await spawnFromOpenForm('a', model);
await viewRoles('exact');
assert.deepEqual(currentForm().entries(), []);
console.log('PASS Roles same-form Save and Spawn with converted legacy choice, configured list and eligible defaults');
// C-694: the add-agent dialog's preview reports the same choice queue-time selection makes, plus the rest of the set.
verify.definePosition({ slug: 'exact', worker_model_pairs: [{ account_id: c.id, model: opus }, { account_id: a.id, model }] });
const staffBefore = verify.db.get<any>('SELECT COUNT(*) n FROM staff').n;
const preview: any = await read('positions/exact/selection');
const direct = verify.roleSelection(verify.position('exact'));
assert.deepEqual(preview.choice, { account: direct.choice!.account.name, model: direct.choice!.model });
assert.equal(preview.considered.length + preview.excluded.length >= 2, true, 'the rest of the set is listed');
assert.equal(verify.db.get<any>('SELECT COUNT(*) n FROM staff').n, staffBefore, 'preview hires nothing');
const queued = verify.session(Number(verify.spawnWorker({ by: boss, position: 'exact', brief: 'Preview check' }).session.slice(2)));
assert.deepEqual([verify.account(queued.account_id!).name, queued.model], [preview.choice.account, preview.choice.model], 'preview matches the real pick');
console.log('PASS add-agent selection preview API matches queue-time selection');

console.log('PASS role API, selected-pair/reason API and browser module syntax');
// A provider can advertise models without naming its default. The role still delegates to it.
const unmarked = verify.defineAccount({ name: 'unmarked', provider: 'codex' });
const resolvedModel = 'gpt-resolved-default';
const unmarkedUsage = usage(0, model, { default_model: undefined, models: [{ id: model }, { id: resolvedModel }] });
verify.setAccountUsage(unmarked.id, unmarkedUsage);
verify.definePosition({ slug: 'default-model', title: 'Provider chooses', kind: 'worker', worker_model_pairs: [] });
const delegated = verify.spawnWorker({ by: boss, position: 'default-model', brief: 'Use the provider default' });
const delegatedId = Number(delegated.session.slice(2));
const delegatedRow = verify.session(delegatedId);
assert.equal(delegated.selection.account_id, unmarked.id, 'a default without a model ID competes in weekly balancing');
assert.equal(delegated.selection.model, null);
assert.equal(delegatedRow.model, null);
assert.equal(delegatedRow.account_id, unmarked.id);
assert.equal(delegatedRow.runtime, 'codex');
assert.equal(verify.switchState(delegatedRow).backend_default, true);

verify.definePosition({ slug: 'account-no-model', title: 'Legacy account chooses', kind: 'worker', account: unmarked.name });
verify.setAccountUsage(unmarked.id, { ...unmarkedUsage, default_model: 'unresolved-provider-label' });
const fromLegacy = verify.spawnWorker({ by: boss, position: 'account-no-model', brief: 'Keep the legacy account' });
assert.equal(fromLegacy.selection.account_id, unmarked.id);
assert.equal(fromLegacy.selection.model, null);
verify.setAccountUsage(unmarked.id, { ...unmarkedUsage, ok: false, error: 'Not signed in' });
assert.throws(() => verify.spawnWorker({ by: boss, position: 'account-no-model', brief: 'Unavailable default' }), /Not signed in/);
verify.setAccountUsage(unmarked.id, usage(100, model, { default_model: undefined }));
assert.throws(() => verify.spawnWorker({ by: boss, position: 'default-model', account: unmarked.name, brief: 'Exhausted default' }), /exhausted quota/);
verify.setAccountUsage(unmarked.id, unmarkedUsage);

const threadRequests: { method: string; model?: string }[] = [];
const injected: unknown[][] = [];
const transcriptItem = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue the existing thread.' }] };
const rollout = join(dir, 'backend-default-fixture.jsonl');
writeFileSync(rollout, JSON.stringify({ type: 'response_item', payload: transcriptItem }) + '\n');
let backendModel = resolvedModel, nextThread = 0, loseThread = false;
const defaultHost = new Host(verify, { log: () => {}, backends: { codex: () => {
  let exit!: () => void;
  const mock = {
    onNotify: (_method: string, _params: object) => {}, stderr: '', async init() {},
    exited: new Promise<void>(resolve => { exit = resolve; }), kill() { exit(); },
    async request(method: string, params: { model?: string; threadId?: string; items?: unknown[] }) {
      if (method === 'thread/start' || method === 'thread/resume') {
        threadRequests.push({ method, model: params.model });
        if (method === 'thread/resume' && loseThread) throw new Error('thread not found');
        return { model: params.model ?? backendModel, thread: { id: params.threadId ?? `backend-default-${++nextThread}`, path: rollout } };
      }
      if (method === 'thread/inject_items') injected.push(params.items!);
      if (method === 'turn/start') {
        setTimeout(() => mock.onNotify('turn/completed', { threadId: params.threadId, turn: { id: 'fixture-turn', status: 'completed' } }), 0);
        return { turn: { id: 'fixture-turn' } };
      }
      if (method === 'model/list') assert.fail('A delegated default does not need a model lookup');
      return {};
    },
  };
  return mock as unknown as import('../src/accounts.ts').CodexServer;
} } });
const previousHostModel = process.env.HARNESS_CODEX_MODEL;
process.env.HARNESS_CODEX_MODEL = 'gpt-host-override';
try {
  await defaultHost.runTurn(delegatedId);
  assert.equal(verify.session(delegatedId).error, null);
  assert.equal(verify.session(delegatedId).model, resolvedModel);
  assert.deepEqual(threadRequests, [{ method: 'thread/start', model: undefined }]);

  backendModel = 'gpt-changed-default';
  assert.equal(verify.queuePrompt(delegatedRow.staff_id, 'Resume after the provider changes its default'), delegatedId);
  await defaultHost.runTurn(delegatedId);
  assert.deepEqual(threadRequests.at(-1), { method: 'thread/resume', model: resolvedModel });
  const oldThread = verify.session(delegatedId).sdk_session_id;
  loseThread = true;
  verify.queuePrompt(delegatedRow.staff_id, 'Recover the lost thread');
  await defaultHost.runTurn(delegatedId);
  assert.equal(verify.session(delegatedId).error, null);
  assert.notEqual(verify.session(delegatedId).sdk_session_id, oldThread);
  assert.deepEqual(threadRequests.slice(-2), [
    { method: 'thread/resume', model: resolvedModel },
    { method: 'thread/start', model: resolvedModel },
  ]);
  assert.deepEqual(injected, [[transcriptItem]]);
  const turns = verify.db.all<{ model: string; account_id: number }>('SELECT model,account_id FROM ledger WHERE session_id=? ORDER BY id', delegatedId);
  assert.deepEqual(turns.map(turn => [turn.model, turn.account_id]), Array.from({ length: 3 }, () => [resolvedModel, unmarked.id]));
  const options = await read('model-options');
  assert.ok(options.recentPairs.some((entry: any) => entry.account_id === unmarked.id && entry.model === resolvedModel));

  const successor = verify.handOver(delegatedId, 'The fixture has pinned the model and restored the existing thread. Continue with the same account and model.').to;
  assert.equal(verify.session(successor).account_id, unmarked.id);
  assert.equal(verify.session(successor).model, resolvedModel);
  await defaultHost.runTurn(successor);
  assert.deepEqual(threadRequests.at(-1), { method: 'thread/start', model: resolvedModel });

  loseThread = false;
  verify.requestSwitch(boss, successor, { model });
  verify.queuePrompt(delegatedRow.staff_id, 'Switch explicitly');
  await defaultHost.runTurn(successor);
  assert.equal(threadRequests.at(-1)?.model, model);
  assert.equal(verify.switchState(verify.session(successor)).backend_default, undefined);
} finally {
  if (previousHostModel === undefined) delete process.env.HARNESS_CODEX_MODEL;
  else process.env.HARNESS_CODEX_MODEL = previousHostModel;
}
console.log('PASS delegated default eligibility, native model pinning, resume, lost-thread restore, ledger, recent picker, handover and explicit switch');

await server.close();
verify.db.raw.close(); rmSync(dir, { recursive: true, force: true });

import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, rmSync, readFileSync } from 'node:fs';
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
  return { ok: true, checked_at: new Date().toISOString(), models: [{ id }],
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
assert.throws(() => h.definePosition({ slug: 'manager', worker_models: [model] }), /only for worker/);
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
assert.throws(() => h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model }), /Explicit model/);
const explicit = h.spawnWorker({ by: boss, position: 'worker', brief: 'Work', model, account: 'b' });
assert.equal(h.staff(explicit.worker.slice(1)).account_id, b.id); assert.equal(explicit.selection, undefined);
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
assert.match((await saveRole({ slug: 'manager', worker_model_pairs: [pair] })).error, /only for worker/);
verify.setAccountUsage(a.id, usage(1)); verify.setAccountUsage(b.id, usage(70));
const exactWorker = verify.spawnWorker({ by: boss, position: 'exact', brief: 'Exact account', model });
assert.equal(exactWorker.selection.account_id, b.id, 'same model on an unlisted account is ineligible even at better pace');
assert.throws(() => verify.spawnWorker({ by: boss, position: 'exact', brief: 'Wrong model', model: opus }), /Explicit model/);
const bypass = verify.spawnWorker({ by: boss, position: 'exact', brief: 'Explicit account', account: 'a' });
assert.equal(bypass.selection, undefined);
assert.equal(verify.staff(bypass.worker.slice(1)).account_id, a.id);
verify.setAccountUsage(b.id, usage(100));
assert.throws(() => verify.spawnWorker({ by: boss, position: 'exact', brief: 'Held exact choice' }), /No eligible/);

const removed = verify.defineAccount({ name: 'recreated', provider: 'codex' });
verify.setAccountUsage(removed.id, usage(1));
const removedPair = { account_id: removed.id, model };
verify.definePosition({ slug: 'stale', title: 'Stale choice', kind: 'worker', worker_model_pairs: [removedPair] });
verify.deleteAccount(removed.name);
const replacement = verify.defineAccount({ name: removed.name, provider: 'codex' });
verify.setAccountUsage(replacement.id, usage(1));
assert.notEqual(replacement.id, removed.id);
assert.equal((await saveRole({ slug: 'stale', title: 'Unrelated edit', worker_model_pairs: [removedPair] })).ok, true);
assert.throws(() => verify.spawnWorker({ by: boss, position: 'stale', brief: 'Deleted exact choice' }), /No eligible/);

const positions: any[] = await (await fetch(base + '/positions')).json();
assert.deepEqual(positions.find(p => p.slug === 'worker').worker_models, [model]);
assert.deepEqual(positions.find(p => p.slug === 'exact').worker_model_pairs, [{ ...pair, account: 'b' }]);
assert.equal((await saveRole({ slug: 'exact', worker_model_pairs: [] })).ok, true);
const fixedWorker = verify.spawnWorker({ by: boss, position: 'exact', brief: 'Fixed defaults again' });
assert.equal(fixedWorker.selection, undefined);
const fixedRuntime = verify.runtimeFor(verify.staff(fixedWorker.worker.slice(1)));
assert.equal(fixedRuntime.account?.id, c.id);
assert.equal(fixedRuntime.model, opus);
assert.equal(verify.session(Number(exactWorker.session.slice(2))).account_id, b.id, 'existing session stays pinned after clearing');
console.log('PASS exact pairs through the role tool and API, exclusions, override, deleted-account identity, and fixed fallback');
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
      this.children = items.flat();
      if (this.tag === 'select') this.value = this.children[0]?.value ?? '';
    },
    get options() { return this.children; },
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
const kind = { value: 'worker', addEventListener(_type: string, change: () => void) { this.change = change; }, change() {} };
const { element, settings } = editor({ ...exact, resolved: { account: 'c', model: opus }, worker_models: [model] }, kind,
  [verify.accountView(verify.account('a')), verify.accountView(verify.account('b')), verify.accountView(verify.account('c'))], 'claude');
const [box, remove] = element.children[1].children, [choices, add] = element.children[2].children;
const hint = element.children[3];
assert.equal(box.options[0].children[0], `Any compatible account - ${model}`);
assert.equal(remove.disabled, true);
assert.ok(!choices.options.some((option: any) => option.children[0] === `b - ${model}`));
box.selectedIndex = 0; box.listeners.change(); remove.listeners.click();
assert.match(hint.textContent, /Uses fixed defaults \(c - claude-opus-5-5\)/);
choices.value = choices.options.find((option: any) => option.children[0] === `b - ${model}`).value;
choices.listeners.change(); add.listeners.click();
assert.deepEqual(settings(), { worker_models: [], worker_model_pairs: [pair], account: 'c', model: opus });
assert.equal(box.options[0].children[0], `b - ${model}`);
assert.ok(!choices.options.some((option: any) => option.children[0] === `b - ${model}`));
remove.listeners.click();
assert.deepEqual(settings(), { worker_models: [], worker_model_pairs: [], account: 'c', model: opus });
kind.value = 'standing'; kind.change();
assert.equal(choices.disabled, true);
assert.deepEqual(settings(), { worker_models: [], worker_model_pairs: [], account: 'c', model: opus });
box.selectedIndex = 0; box.listeners.change(); remove.listeners.click();
choices.value = choices.options.find((option: any) => option.children[0] === `a - ${model}`).value;
choices.listeners.change(); add.listeners.click();
assert.deepEqual(settings(), { worker_models: [], worker_model_pairs: [], account: 'a', model });
console.log('PASS Roles list add/remove, no duplicate, legacy conversion, empty fallback and fixed standing settings');

// Drive the actual Roles view and its Save action against the HTTP API through DOM stand-ins.
const roleSource = js.slice(js.indexOf('function roleRuntimeEditor('), js.indexOf('// ── inbox ──', js.indexOf('async function viewRoles(')));
const formHelpers = js.slice(js.indexOf('function act('), js.indexOf('// ── state, sidebar, routing ──'));
const main = node('main', {});
const read = async (path: string) => (await fetch(base + '/' + path)).json();
let failPositionsRead = false, spawned: any;
let heldPositionsRead: { started: () => void; release: Promise<void> } | undefined;
const viewRoles = new Function('api', 'tool', 'el', 'main', 'refresh', 'route', 'list', 'location',
  pickerSource + formHelpers + roleSource + '; return viewRoles;')(
    async (path: string) => {
      if (path === 'positions' && heldPositionsRead) {
        const held = heldPositionsRead;
        heldPositionsRead = undefined;
        held.started();
        await held.release;
      }
      if (path === 'positions' && failPositionsRead) {
        failPositionsRead = false;
        throw Error('Simulated positions read failure after Save');
      }
      return read(path);
    }, async (name: string, args: object) => {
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
  const editorRoot = findNode(main, n => n.children?.[0]?.class === 'role-model-heading');
  const toggle = editorRoot.children[0].children[1];
  const [list, minus] = editorRoot.children[1].children;
  const [picker, plus] = editorRoot.children[2].children;
  const save = findNode(main, n => n.tag === 'button' && n.children[0] === 'Save');
  return {
    openOtherList: () => toggle.listeners.click(),
    entries: () => list.options.map((option: any) => option.children[0]),
    add(label: string) {
      picker.value = picker.options.find((option: any) => option.children[0] === label).value;
      picker.listeners.change(); plus.listeners.click();
    },
    removeFirst() {
      list.selectedIndex = 0;
      list.listeners.change(); minus.listeners.click();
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
  const worker = verify.staff(spawned.worker.slice(1));
  const runtime = verify.explainRuntime(worker);
  assert.equal(runtime.account, expectedAccount);
  assert.equal(runtime.model, expectedModel);
}
process.env.HARNESS_ACCOUNT = 'c';
process.env.HARNESS_MODEL = opus;
process.env.HARNESS_CODEX_MODEL = model;
const sonnet = 'claude-sonnet-4-6';
verify.setAccountUsage(c.id, usage(40, opus, { models: [{ id: opus }, { id: sonnet }] }));
await viewRoles('exact');
const initialForm = currentForm();
initialForm.add(`b - ${model}`);
initialForm.openOtherList();
assert.deepEqual(initialForm.entries(), [`c - ${opus}`]);
initialForm.removeFirst();
initialForm.add(`a - ${model}`);
await initialForm.save();
assert.deepEqual((await exactRole()).worker_model_pairs, [{ ...pair, account: 'b' }], 'editing fixed fallback keeps the pacing list');
assert.equal((await exactRole()).account, 'a');
assert.equal((await exactRole()).model, model);
initialForm.openOtherList();
assert.deepEqual(initialForm.entries(), [`b - ${model}`]);
initialForm.removeFirst();
await initialForm.save();
assert.deepEqual((await exactRole()).worker_model_pairs, []);
assert.ok(findNode(main, n => n.textContent?.includes(`Will run in Codex on a, model ${model}`)));
await spawnFromOpenForm('a', model);

await viewRoles('exact');
const reopened = currentForm();
reopened.openOtherList();
assert.deepEqual(reopened.entries(), [`a - ${model}`]);
reopened.removeFirst();
reopened.add('b - Default model');
await reopened.save();
assert.equal((await exactRole()).account, 'b');
assert.equal((await exactRole()).model, '');
assert.ok(findNode(main, n => n.textContent?.includes(`Will run in Codex on b, model ${model}`)));
await spawnFromOpenForm('b', model);
reopened.removeFirst();
reopened.add(`Default account - ${sonnet}`);
await reopened.save();
assert.equal((await exactRole()).account, '');
assert.equal((await exactRole()).model, sonnet);
assert.ok(findNode(main, n => n.textContent?.includes(`Will run in Claude Code on c, model ${sonnet}`)));
await spawnFromOpenForm('c', sonnet);
reopened.removeFirst();
await reopened.save();
assert.equal((await exactRole()).account, '');
assert.equal((await exactRole()).model, '');
assert.ok(findNode(main, n => n.textContent?.includes(`Will run in Claude Code on c, model ${opus}`)));
await spawnFromOpenForm('c', opus);

reopened.add(`a - ${model}`);
failPositionsRead = true;
let markStarted!: () => void, finishRead!: () => void;
const started = new Promise<void>(resolve => { markStarted = resolve; });
const release = new Promise<void>(resolve => { finishRead = resolve; });
heldPositionsRead = { started: markStarted, release };
const saving = reopened.save();
assert.equal(await Promise.race([started.then(() => true), saving.then(() => false)]), true, 'Save refreshes its runtime preview');
try {
  assert.ok(findNode(main, n => n.textContent?.includes('Loading saved defaults for the preview')));
  assert.ok(!findNode(main, n => n.textContent?.includes('Will run in Claude Code on c')));
} finally {
  finishRead();
}
await saving;
assert.equal((await exactRole()).account, 'a', 'Save succeeded even though its preview refresh failed');
assert.ok(findNode(main, n => n.textContent?.includes('Saved defaults could not be loaded')));
assert.ok(!findNode(main, n => n.textContent?.includes('Will run in Claude Code on c')));
await spawnFromOpenForm('a', model);
await viewRoles('exact');
const inherited = currentForm();
assert.deepEqual(inherited.entries(), []);
inherited.openOtherList();
assert.deepEqual(inherited.entries(), [`a - ${model}`]);
assert.ok(findNode(main, n => n.textContent?.includes(`Will run in Codex on a, model ${model}`)));
console.log('PASS Roles same-form Save, preview and Spawn: clear pacing, account/model inheritance, clear defaults and failed preview refresh');

console.log('PASS role API, selected-pair/reason API and browser module syntax');
await server.close();
verify.db.raw.close(); rmSync(dir, { recursive: true, force: true });

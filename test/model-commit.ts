// Execute the actual dialog with a small DOM adapter; browser tests cover native input/visuals.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
const body = html.slice(html.indexOf('async function openModelDialog('), html.indexOf('\nfunction workerProgressLine('));
const clone = (x: any) => JSON.parse(JSON.stringify(x));
const deferred = () => { let resolve!: (x: any) => void; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const target = { id: 'gpt-6-sol', name: 'gpt-6-sol', provider: 'codex', accounts: ['codex', 'codex-alt'], uses: 2 };
const other = { id: 'claude-opus-5-5', name: 'claude-opus-5-5', provider: 'claude', accounts: ['claude'], uses: 1 };
function fixture() {
  const root: any[] = [], posts: any[] = [], reads: string[] = [];
  let focused: any, focusRestored = 0;
  const state: any = { active: { session: 'S-1', model: other.id, provider: 'claude', account: 'claude' }, sessions: [{ id: 'S-1', switching: {} }] };
  const catalogue = { models: [clone(target), clone(other)] };
  let readHook: ((path: string) => Promise<any> | undefined) | undefined;
  let postHook: ((name: string, args: any) => Promise<any>) | undefined;
  class Node {
    tag: string; children: any[] = []; events: Record<string, any[]> = {}; _value = ''; _text: string | null = null;
    open = false; isConnected = true; disabled = false; checked = false; hidden = false; name = ''; type = ''; className = ''; id = ''; onclick?: () => any;
    constructor(tag: string, attrs: any = {}, ...children: any[]) { this.tag = tag; Object.assign(this, attrs); this.append(...children); }
    append(...items: any[]) { this.children.push(...items.flat().filter(x => x != null)); }
    replaceChildren(...items: any[]) { this.children = []; this._value = ''; this.append(...items); }
    set textContent(x: string) { this._text = x; }
    get textContent(): string { return this._text ?? this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
    set value(x: string) { this._value = x; }
    get value(): string { return this.tag === 'select' && !this._value ? (this.children.find(c => c.selected) ?? this.children[0])?.value ?? '' : this._value; }
    addEventListener(name: string, fn: any) { (this.events[name] ??= []).push(fn); }
    emit(name: string) { let prevented = false; for (const fn of this.events[name] ?? []) fn({ preventDefault() { prevented = true; } }); return prevented; }
    showModal() { this.open = true; }
    close() { this.open = false; this.emit('close'); }
    remove() { this.isConnected = false; }
    focus() { focused = this; }
    querySelectorAll(selector: string): Node[] {
      return this.children.flatMap(c => c instanceof Node ? [...(selector.split(',').map(x => x.trim()).includes(c.tag) ? [c] : []), ...c.querySelectorAll(selector)] : []);
    }
  }
  const document = { activeElement: { isConnected: true, focus() { focusRestored++; } }, body: { append(x: any) { root.push(x); } } };
  const context = { epoch: 0 };
  const location = { hash: '#/team/swap/chat' };
  const api = async (path: string) => { reads.push(path); const intercepted = readHook?.(path); return intercepted ? await intercepted : clone(path.startsWith('staff/') ? state : catalogue); };
  const tool = async (name: string, args: any) => { posts.push([name, clone(args)]); return postHook ? await postHook(name, args) : 'Request queued'; };
  const open = new Function('api', 'tool', 'el', 'document', 'location', 'context', 'let modelDialog = null, modelDialogHash; const pendingModelCommits = new Set();\n' + body.replaceAll('contextEpoch', 'context.epoch') + '\nreturn openModelDialog;')(
    api, tool, (tag: string, attrs: any, ...children: any[]) => new Node(tag, attrs, ...children), document, location, context);
  const dialog = () => root.at(-1) as Node;
  const find = (predicate: (n: any) => boolean) => dialog().querySelectorAll('button,input,select,p,fieldset').find(predicate)!;
  const button = (label: string) => find(n => n.tag === 'button' && n.textContent === label);
  const choose = (id = target.id) => find(n => n.tag === 'button' && n.textContent.startsWith(id + ' ·')).onclick!();
  const action = (name: string) => {
    const radios = dialog().querySelectorAll('input'); for (const radio of radios) radio.checked = radio.value === name;
    radios.find(r => r.value === name)!.emit('change');
  };
  const escape = () => { if (!dialog().emit('cancel')) dialog().close(); };
  return { open: () => open({ handle: 'swap', active: clone(state.active) }), dialog, button, choose, action, escape, find,
    state, catalogue, location, context, posts, reads, document, get focusRestored() { return focusRestored; },
    setReadHook(fn: typeof readHook) { readHook = fn; }, setPostHook(fn: typeof postHook) { postHook = fn; } };
}

{
  const f = fixture(); await f.open();
  assert.equal(f.button('Commit').disabled, true);
  f.action('session_handover'); f.choose(); f.find(n => n.tag === 'select').value = 'codex-alt';
  f.action('session_switch'); f.choose(other.id); f.choose(); f.action('session_handover');
  f.find(n => n.tag === 'select').value = 'codex-alt';
  assert.equal(f.posts.length, 0, 'every model/account/action edit is draft only');
  assert.equal(f.button('Commit').disabled, false);
  assert.equal(f.dialog().querySelectorAll('input').find(n => n.checked)!.value, 'session_handover');
  await f.button('Commit').onclick!();
  assert.deepEqual(f.posts, [['session_handover', { session: 'S-1', model: target.id, account: 'codex-alt' }]]);
  assert.equal(f.button('Commit').disabled, true); assert.ok(f.dialog().open);
  await f.button('Commit').onclick!(); assert.equal(f.posts.length, 1, 'accepted request never replays');
  f.button('Close').onclick!(); assert.equal(f.focusRestored, 1);
}
for (const cancel of ['Cancel', 'Escape']) {
  const f = fixture(); await f.open(); f.choose(); f.action('session_handover');
  cancel === 'Cancel' ? f.button('Cancel').onclick!() : f.escape();
  assert.equal(f.posts.length, 0); assert.equal(f.dialog().open, false); assert.equal(f.focusRestored, 1);
  await f.open(); assert.equal(f.button('Commit').disabled, true, 'reopening discards prior draft');
}
console.log('PASS draft edits, final captured action/target, Commit-only submission, Cancel/Escape, acknowledgement and focus');

{
  const f = fixture(); await f.open(); f.choose();
  const gate = deferred(); f.setPostHook(async () => gate.promise);
  const first = f.button('Commit').onclick!(); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.posts.length, 1); assert.equal(f.button('Cancel').disabled, true);
  assert.ok(f.dialog().querySelectorAll('button,input,select').every(n => n.disabled));
  f.escape(); assert.ok(f.dialog().open, 'Escape cannot dismiss an in-flight Commit');
  await f.button('Commit').onclick!(); assert.equal(f.posts.length, 1);
  gate.resolve('Swap queued'); await first;
}
{
  const f = fixture(); await f.open(); f.choose(); f.action('session_handover');
  f.find(n => n.tag === 'select').value = 'codex-alt';
  f.setPostHook(async () => { throw Error('Server refused'); }); await f.button('Commit').onclick!();
  assert.equal(f.find(n => n.tag === 'select').value, 'codex-alt');
  assert.equal(f.dialog().querySelectorAll('input').find(n => n.checked)!.value, 'session_handover');
  assert.equal(f.button('Commit').disabled, false); assert.ok(f.dialog().textContent.includes('Server refused'));
  f.setPostHook(undefined); f.action('session_switch'); await f.button('Commit').onclick!();
  assert.equal(f.posts[1][0], 'session_switch'); assert.equal(f.posts[1][1].account, 'codex-alt');
}
{
  const f = fixture(); await f.open(); f.choose();
  const gate = deferred(); f.setPostHook(async () => gate.promise);
  const pending = f.button('Commit').onclick!(); await new Promise(resolve => setTimeout(resolve, 0));
  f.dialog().close(); // navigation can close a modal, unlike blocked pending Escape
  await f.open();
  assert.ok(f.dialog().textContent.includes('is being submitted'));
  assert.equal(f.button('Commit').disabled, true);
  await f.button('Commit').onclick?.(); assert.equal(f.posts.length, 1, 'reopened dialog cannot duplicate an in-flight request');
  gate.resolve('Queued'); await pending;
  f.button('Close').onclick!(); await f.open();
  assert.ok(f.dialog().querySelectorAll('button').some(n => n.textContent.startsWith(target.id)), 'completed request clears the navigation guard');
}
console.log('PASS pending lock, duplicate guard, failure retains editable final choice, corrected retry');

for (const kind of ['ended', 'replaced', 'pending', 'incompatible', 'navigated', 'company-switched']) {
  const f = fixture(); await f.open(); f.choose();
  if (kind === 'ended') f.state.active = null;
  if (kind === 'replaced') f.state.active.session = 'S-2';
  if (kind === 'pending') f.state.sessions[0].switching.pending = { model: other.id };
  if (kind === 'incompatible') f.catalogue.models[0].accounts = [];
  if (kind === 'company-switched') f.context.epoch++;
  if (kind === 'navigated') f.location.hash = '#/team/other';
  await f.button('Commit').onclick!(); assert.equal(f.posts.length, 0, kind + ' must not submit');
}
{
  const f = fixture(), gate = deferred(); f.setReadHook(() => gate.promise);
  const opening = f.open(); f.escape(); gate.resolve(clone(f.state)); await opening;
  assert.equal(f.posts.length, 0); assert.equal(f.reads.length, 1, 'closing during fresh lifecycle read stops loading');
}
{
  const f = fixture(); await f.open(); f.choose(); const gate = deferred();
  f.setReadHook(path => path.startsWith('staff/') ? gate.promise : undefined);
  const pending = f.button('Commit').onclick!(); f.context.epoch++; gate.resolve(clone(f.state)); await pending;
  assert.equal(f.posts.length, 0, 'company switch during Commit validation cannot submit even with the same route');
}
{
  const f = fixture(); f.state.sessions[0].switching.handover = { model: target.id }; await f.open();
  assert.ok(f.dialog().textContent.includes('already waiting')); assert.equal(f.button('Commit').disabled, true);
  assert.equal(f.button('Cancel queued swap'), undefined, 'a waiting handover is not a swap to cancel');
}
{
  const f = fixture(); f.state.sessions[0].switching.pending = { model: target.id }; await f.open();
  assert.ok(f.dialog().textContent.includes('already queued')); assert.equal(f.button('Commit').disabled, true);
  f.setPostHook(async () => { throw Error('Server refused'); });
  await f.button('Cancel queued swap').onclick!();
  assert.ok(f.dialog().textContent.includes('Server refused'));
  assert.equal(f.button('Cancel queued swap').disabled, false, 'a refused cancel can be retried');
  f.setPostHook(async () => 'Cancelled the swap');
  await f.button('Cancel queued swap').onclick!();
  assert.deepEqual(f.posts.at(-1), ['session_switch', { session: 'S-1', cancel: true }]);
  assert.ok(f.dialog().textContent.includes('Cancelled the swap'));
  assert.equal(f.button('Cancel queued swap'), undefined, 'the button goes once the swap is withdrawn');
  assert.equal(f.posts.length, 2);
}

{
  const f = fixture(), gate = deferred(); f.setReadHook(path => path === 'model-options' ? gate.promise : undefined);
  const opening = f.open(); await new Promise(resolve => setTimeout(resolve, 0));
  f.escape(); gate.resolve(clone(f.catalogue)); await opening;
  assert.equal(f.posts.length, 0); assert.equal(f.dialog().open, false, 'closing during catalogue read stops loading');
}
console.log('PASS fresh lifecycle/pending/catalogue guards, route/close races and no hidden submission path');

// Antigravity: a change on the session's own sign-in keeps the session, so the swap/handover choice is not offered.
const neon = { id: 'gemini-4-neon', name: 'gemini-4-neon', provider: 'gemini', accounts: ['agy', 'agy-other'], uses: 1,
  effort_by_account: { agy: ['low', 'high'], 'agy-other': ['low'] } };
function agyFixture() {
  const f = fixture();
  f.state.active = { session: 'S-1', model: 'gemini-4-carbon', provider: 'gemini', account: 'agy' };
  f.catalogue.models = [clone(neon), clone(target)];
  (f.catalogue as any).agy_accounts = ['agy', 'agy-other'];
  return f;
}
const shown = (f: ReturnType<typeof fixture>) => ({
  actions: !f.find(n => n.tag === 'fieldset').hidden,
  kept: !f.find(n => n.tag === 'p' && n.textContent.startsWith('Applies on the next turn in this session')).hidden,
  swapText: !f.find(n => n.tag === 'p' && n.textContent.startsWith('Direct swap:')).hidden });
{
  const f = agyFixture(); await f.open();
  f.action('session_handover'); f.choose(neon.id);
  assert.deepEqual(shown(f), { actions: false, kept: true, swapText: false }, 'same agy sign-in: one action, explained');
  f.find(n => n.tag === 'select' && n.id === 'switch-effort').value = 'high';
  await f.button('Commit').onclick!();
  assert.deepEqual(f.posts, [['session_switch', { session: 'S-1', model: neon.id, account: 'agy', effort: 'high' }]],
    'submits through session_switch even if handover was picked before');
}
{
  const f = agyFixture(); await f.open(); f.choose(neon.id);
  const account = f.find(n => n.tag === 'select' && n.id === 'switch-account');
  account.value = 'agy-other'; account.emit('change');
  assert.deepEqual(shown(f), { actions: true, kept: false, swapText: true }, 'another account restores the choices');
  account.value = 'agy'; account.emit('change');
  assert.equal(shown(f).actions, false);
  f.choose(target.id);
  assert.deepEqual(shown(f), { actions: true, kept: false, swapText: true }, 'another runtime restores the choices');
}
for (const change of ['account', 'runtime', 'no-longer-agy']) {
  const f = agyFixture(); await f.open(); f.choose(neon.id);
  if (change === 'account') f.state.active.account = 'agy-other';
  if (change === 'runtime') f.state.active.provider = 'claude';
  if (change === 'no-longer-agy') (f.catalogue as any).agy_accounts = [];
  await f.button('Commit').onclick!();
  assert.equal(f.posts.length, 0, change + ': a changed path is never submitted silently');
  assert.ok(f.dialog().textContent.includes('account or runtime changed'), change);
}
{
  const f = agyFixture(); f.state.active.provider = 'claude'; f.state.active.account = 'claude'; await f.open();
  f.choose(neon.id); f.find(n => n.tag === 'select' && n.id === 'switch-account').value = 'agy';
  assert.equal(shown(f).actions, true, 'moving onto agy from another runtime keeps both choices');
  assert.match(f.dialog().textContent, /Antigravity receives earlier messages and tool activity in its first prompt/);
  f.action('session_switch');
  await f.button('Commit').onclick!();
  assert.deepEqual(f.posts, [['session_switch', { session: 'S-1', model: neon.id, account: 'agy' }]]);
}
console.log('PASS agy same-session change: single action and wording, choices restored off that path, path rechecked on Commit');

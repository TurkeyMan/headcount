// Executes actual product functions with a minimal DOM and controlled API completion order.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const html = readFileSync(process.env.T95_HTML || new URL('../src/web/index.html', import.meta.url), 'utf8');
class Node {
  constructor(tag, props = {}, children = []) { Object.assign(this, { tag, children, style: {}, isConnected: true, value: '', scrollHeight: 100, scrollTop: 0, clientHeight: 100, listeners: {} }, props); }
  append(...children) { this.children.push(...children.flat()); }
  replaceChildren(...children) { this.children = children.flat(); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  focus() {}
}
const requests = [], drafts = new Map();
const context = vm.createContext({
  contextReadAbort: new AbortController(),
  el: (tag, props, ...children) => new Node(tag, props, children.flat()),
  api: path => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
  location: { hash: '#/team/alice/chat' }, S: { me: 'tester' },
  keepDraft() {}, chatDraft: key => { if (!drafts.has(key)) drafts.set(key, {}); return drafts.get(key); },
  imageTray: () => ({ strip: new Node('div') }), watchDraft() {},
  postDraft: async (_key, _tray, post) => { await post('sent', []); return {}; },
  refresh: async () => {}, richText: x => x, when: x => x, hrefFor: x => x,
  sendsOnEnter: () => false, setInterval: () => 1, clearInterval() {}, tool: async () => {},
});
vm.runInContext(html.slice(html.indexOf('function chatPane('), html.indexOf('// ── team member')), context);
const windowOf = end => ({ total_messages: end, members: ['@tester','@alice'], messages: Array.from({ length: 200 }, (_, i) => ({ id: end - 199 + i, body: 'message ' + (end - 199 + i), author: '@alice', at: 'now' })) });
let notices = 0;
const pane = context.chatPane('C-1', async () => 'C-1', 'dm:alice', () => notices++);
const text = () => JSON.stringify(pane.node.children);
let load = pane.load(); requests.shift().resolve(windowOf(208)); await load;
assert.ok(text().includes('message 208'));
load = pane.load(); requests.shift().resolve(windowOf(209)); await load;
assert.ok(text().includes('message 209'), 'same-size capped window must redraw');
const old = pane.load(), oldReq = requests.shift(), fresh = pane.load(), freshReq = requests.shift();
freshReq.resolve(windowOf(211)); await fresh; oldReq.resolve(windowOf(210)); await old;
assert.ok(text().includes('message 211'), 'late older response must not roll back transcript');
const before = notices; load = pane.load(); context.location.hash = '#/team/bob/chat'; requests.shift().resolve(windowOf(212)); await load;
assert.equal(notices, before, 'navigation must discard membership update too');
assert.ok(!text().includes('message 212'));
context.location.hash = '#/team/alice/chat'; load = pane.load(); pane.node.isConnected = false; requests.shift().resolve(windowOf(213)); await load;
assert.ok(!text().includes('message 213'), 'detached pane cannot render');
context.location.hash = '#/decisions';
vm.runInContext(html.slice(html.indexOf('function sideChat('), html.indexOf('/** A decision someone')), context);
const side = context.sideChat({ side_chat: 'C-2', from: '@alice', to: '@tester' });
requests.shift().resolve(windowOf(208)); await new Promise(r => setImmediate(r));
assert.ok(JSON.stringify(side).includes('message 208'));
const input = side.children.find(n => n?.class === 'composer').children[0];
await input.listeners.keydown?.({});
// Side-chat initial request is outside the capped window; all 200 replies remain.
assert.equal(side.children.find(n => n?.class === 'side-msgs').children.length, 200);
console.log('PASS actual chatPane: capped window, stale request, navigation, detached pane; sideChat capped window');

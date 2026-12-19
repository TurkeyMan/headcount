import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'harness-code-refs-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { callTool } = await import('../src/tools.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const { startWeb: startSignedOutWeb } = await import('../src/web.ts');
const { codeRefLabel, codeRefBranchUrl } = await import('../src/code-refs.ts');
const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'human', kind: 'human' });
h.hire({ handle: 'owner', kind: 'agent', position: 'coder' });
h.hire({ handle: 'manager', kind: 'agent', position: 'manager' });
h.hire({ handle: 'coder', kind: 'agent', position: 'coder' });
h.hire({ handle: 'outsider', kind: 'agent', position: 'coder' });
const tid = h.createTicket({ by: h.staff('owner').id, owner: 'owner', assignee: 'coder', title: 'Code reference fixture' });
const other = h.createTicket({ by: h.staff('owner').id, title: 'Other ticket' });
const call = (who: string, name: string, args: object) => callTool({ h, staffId: h.staff(who).id }, name, { ticket: tid, ...args });
const add = (who: string, args: object) => JSON.parse(call(who, 'code_ref_add', args));
const repo = 'https://github.com/example/repo';
const local = add('coder', { local_path: 'D:\\isolated\\repo', branch: 'refs/heads/ticket/T-84', base_ref: 'refs/heads/master' });
assert.equal(codeRefLabel(local), '[refs/heads/ticket/T-84]');
const pr = add('owner', { repo_url: repo, pr_url: repo + '/pull/42' });
const both = add('human', { repo_url: repo, branch: 'task/branch_name', pr_url: repo + '/pull/43', title: '<script>literal</script>' });
add('manager', { repo_url: 'https://example.org/different/repo', pr_url: 'https://example.org/review/long-pointer' });
assert.equal(codeRefLabel(both), '[task/branch_name - #43]');
assert.equal(codeRefBranchUrl(both), repo + '/tree/task/branch_name');
assert.equal(codeRefBranchUrl({ ...both, branch: 'refs/heads/topic' }), repo + '/tree/topic');
assert.equal(codeRefBranchUrl({ ...both, branch: 'refs/heads/topic/a#b?c' }), repo + '/tree/topic/a%23b%3Fc');
assert.equal(codeRefBranchUrl({ ...both, repo_url: repo + '.git' }), repo + '/tree/task/branch_name');
assert.equal(codeRefBranchUrl({ ...both, repo_url: 'https://example.org/repo' }), 'https://example.org/repo');
assert.equal(codeRefLabel(pr), '[#42]');
const before = h.codeRefs(tid);
for (const name of ['code_ref_add', 'code_ref_update', 'code_ref_remove']) {
  assert.throws(() => call('outsider', name, { repo_url: repo, branch: 'x', reference: local.id, version: 1 }), /Only the ticket/);
}
for (const url of ['javascript:alert(1)', 'http://example.org/repo', 'https://user:secret@example.org/repo', 'https://example.org/repo?token=secret', 'https://example.org/repo#secret', 'https://example.org/white space', 'https://example.org/\\repo']) {
  assert.throws(() => add('coder', { repo_url: url, branch: 'x' }));
}
assert.throws(() => add('coder', { repo_url: repo }), /branch or a PR/);
assert.throws(() => add('coder', { branch: 'x' }), /repository URL/);
assert.throws(() => add('coder', { local_path: 'relative/repo', branch: 'x' }), /absolute/);
assert.throws(() => add('coder', { repo_url: repo, branch: 'x\ny' }), /control/);
assert.deepEqual(h.codeRefs(tid), before);
const edited = JSON.parse(call('coder', 'code_ref_update', { reference: local.id, version: 1, branch: 'refs/heads/updated', title: 'local' }));
assert.equal(edited.version, 2); assert.equal(edited.local_path, local.local_path);
assert.equal(edited.added_by, h.staff('coder').id);
assert.throws(() => call('owner', 'code_ref_update', { reference: local.id, version: 1, branch: 'stale' }), /changed/);
assert.throws(() => call('owner', 'code_ref_remove', { reference: local.id, version: 1 }), /changed/);
assert.throws(() => call('owner', 'code_ref_remove', { ticket: other, reference: local.id, version: 2 }), /No such code reference/);
const cleared = JSON.parse(call('owner', 'code_ref_update', { reference: local.id, version: 2, title: null }));
assert.equal(cleared.title, null); assert.equal(cleared.updated_by, h.staff('owner').id);
assert.match(call('coder', 'ticket_get', {}), /Code references.*declared pointers/);
assert.match(h.renderTicket(tid), /checkout: D:\\isolated\\repo/);
assert.match(h.renderTicket(tid), /PR: https:\/\/github.com\/example\/repo\/pull\/42/);
const event = h.db.get<any>("SELECT * FROM events WHERE type='ticket.code_ref' ORDER BY id DESC LIMIT 1")!;
assert.equal(event.actor_id, h.staff('owner').id);
assert.equal(JSON.parse(event.payload).reference.version, 3);
// A second migration/open leaves existing records and provenance intact.
const reopened = new DB();
assert.deepEqual(reopened.all('SELECT * FROM ticket_code_refs WHERE ticket_id=? ORDER BY id', tid), h.codeRefs(tid));
reopened.raw.close();
const reopenedAgain = new DB(); reopenedAgain.raw.close();
// Simulate an existing database predating this additive table, retaining all older records.
const legacyPath = join(home, 'before-code-refs.db');
h.db.raw.prepare('VACUUM INTO ?').run(legacyPath);
const legacy = new DB(legacyPath);
legacy.raw.exec('DROP TABLE ticket_code_refs'); legacy.raw.close();
const migrated = new DB(legacyPath);
assert.equal(migrated.get<any>('SELECT title FROM tickets WHERE id=?', tid)!.title, 'Code reference fixture');
assert.deepEqual(migrated.all('SELECT * FROM ticket_code_refs'), []);
migrated.raw.close();
const migratedAgain = new DB(legacyPath); migratedAgain.raw.close();
h.reviewRequest(h.staff('owner').id, tid, 'Inspect references');
const reviewEvent = h.db.get<any>("SELECT payload FROM events WHERE type='review.requested' ORDER BY id DESC LIMIT 1")!;
const chat = JSON.parse(reviewEvent.payload).conversation;
const message = h.db.get<any>('SELECT body FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1', chat)!.body;
assert.match(message, /Code references.*declared pointers/);
assert.match(message, /refs\/heads\/updated/); assert.match(message, /\/pull\/43/);
assert.equal(h.ticket(tid).status, 'review');
// Modern structured requests carry the same declared pointers without altering the immutable packet.
h.updateTicket(tid, h.staff('owner').id, { status: 'in_progress' });
h.reviewRequest(h.staff('owner').id, tid, undefined, { commit: '1'.repeat(40), branch: 'ticket/T-84', prs: [], brief: 'Exact source fixture' });
const structuredEvent = h.db.get<any>("SELECT summary FROM events WHERE type='review.requested' ORDER BY id DESC LIMIT 1")!;
assert.match(structuredEvent.summary, /Code references.*declared pointers/);
assert.match(structuredEvent.summary, /refs\/heads\/updated/);
assert.match(structuredEvent.summary, /\/pull\/43/);
assert.equal(JSON.parse(h.db.get<any>('SELECT packet_json FROM review_rounds WHERE ticket_id=? ORDER BY round DESC LIMIT 1', tid)!.packet_json).brief, 'Exact source fixture');
const port = Number(process.env.HARNESS_CODE_REF_TEST_PORT || (process.argv.includes('--serve') ? 18684 : 0));
const web = await new Promise<ReturnType<typeof startWeb>>(ready => {
  const app = startWeb(h, { me: 'human', port, onListening: () => ready(app) });
});
const deniedWeb = await new Promise<ReturnType<typeof startSignedOutWeb>>(ready => {
  const app = startSignedOutWeb(h, { me: 'human', port: port === 0 ? 0 : port + 1,
    authDb: join(home, 'signed-out.db'), publicOrigin: '', onListening: () => ready(app) });
});
const get = async (path: string) => (await fetch(web.url + path)).json();
const post = async (name: string, body: object) => {
  const response = await fetch(web.url + '/api/tool/' + name, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: tid, ...body }) });
  return { status: response.status, body: await response.json() };
};
try {
  const detail = await get('/api/ticket/' + tid);
  assert.equal(detail.code_refs.length, 4); assert.equal(detail.can_edit_code_refs, true);
  const deniedDetail = await fetch(deniedWeb.url + '/api/ticket/' + tid);
  assert.equal(deniedDetail.status, 401);
  const deniedPost = await fetch(deniedWeb.url + '/api/tool/code_ref_add', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: tid, repo_url: repo, branch: 'denied' }) });
  assert.equal(deniedPost.status, 401);
  assert.equal(detail.code_refs.find((r: any) => r.id === both.id).label, '[task/branch_name - #43]');
  assert.equal(detail.code_refs.find((r: any) => r.id === both.id).branch_url, repo + '/tree/task/branch_name');
  const res = await post('code_ref_add', { repo_url: repo, branch: 'http-added', added_by: h.staff('outsider').id });
  assert.equal(res.status, 200); assert.equal(res.body.result.added_by, h.staff('human').id);
  assert.equal((await post('code_ref_add', { repo_url: 'https://a:b@example.org', branch: 'x' })).status, 400);
  call('owner', 'code_ref_remove', { reference: pr.id, version: 1 });
  assert.equal(h.codeRefs(tid).some(r => r.id === pr.id), false);
  const html = await (await fetch(web.url)).text();
  const js = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/)![1];
  new Function(js.replace(/^import .*;\r?$/gm, '')); // body syntax; full ES module is separately checked by node --check
  console.log('PASS: add/update/remove, versions, permissions, URL validation, events, idempotent migration, handoff, HTTP and browser script syntax');
  if (process.argv.includes('--serve')) {
    console.log(`BROWSER_FIXTURE=${web.url}/#/tickets/T-${tid} HOME=${home}`);
    await new Promise(() => {});
  }
} finally { await deniedWeb.close(); await web.close(); h.db.raw.close(); rmSync(home, { recursive: true, force: true }); }

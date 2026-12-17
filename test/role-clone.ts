// Cloning and deleting roles through the MCP tools: a clone copies the whole configuration under a new ID and title, and
// delete keeps its refusals for occupied roles and roles others report to. Also the secondary-company rules for both tools.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'harness-role-clone-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN', 'HARNESS_ACCOUNT']) delete process.env[k];
const { Harness } = await import('../src/harness.ts');
const { DB } = await import('../src/db.ts');
const { callTool } = await import('../src/tools.ts');
const { secondaryAllows } = await import('../src/web-companies.ts');
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);

const h = new Harness(new DB(join(root, 'harness.db')));
try {
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  h.definePosition({ slug: 'lead', title: 'Lead', can_manage: true, reports_to: 'manager' });
  h.hire({ handle: 'lead-agent', kind: 'agent', position: 'lead' });
  h.definePosition({ slug: 'staffer', title: 'Staffer', reports_to: 'manager' });
  h.hire({ handle: 'clerk', kind: 'human', position: 'staffer' });
  h.definePosition({ slug: 'helpers', title: 'Helpers', reports_to: 'manager' });
  h.hire({ handle: 'helper', kind: 'agent', position: 'helpers' });
  const boss = h.staff('boss').id, agent = h.staff('lead-agent').id, clerk = h.staff('clerk').id, helper = h.staff('helper').id;
  const as = (id: number) => (name: string, args: object) => JSON.parse(callTool({ h, staffId: id }, name, args));
  const bossTool = as(boss), agentTool = as(agent);
  h.defineProject({ by: boss, slug: 'web', name: 'Web app' });
  h.defineProject({ by: boss, slug: 'old', name: 'Old' });

  const claude = h.account('claude').id, codex = h.account('codex').id;
  for (const [id, model] of [[claude, 'claude-opus-5-5'], [codex, 'gpt-6.1-sol']] as const)
    h.setAccountUsage(id, { ok: true, checked_at: new Date().toISOString(), windows: [], models: [{ id: model, default: true, effort_levels: ['low', 'high'] }], default_model: model });
  h.definePosition({ slug: 'web-coder', title: 'Web coder', kind: 'worker', reports_to: 'lead', project: 'web', can_manage: true,
    description: 'Builds the web app', role_prompt: 'Write tests first.', expertise: ['web-ui', 'playwright'],
    worker_model_pairs: [{ account_id: claude, model: 'claude-opus-5-5', effort: 'high' }, { account_id: codex, model: 'gpt-6.1-sol', effort: null }],
    network: false, codex_sandbox: 'full', exhaustion_migration: 'swap' });
  const folders = ['one', 'two'].map(name => { const path = join(root, name); mkdirSync(path); return realpathSync(path); });
  h.savePositionWorkdirs('web-coder', folders.slice().reverse(), '');
  h.ctxSet(h.staff(boss), 'web-coder', 'note', 'only for the source');
  h.hire({ handle: 'pool-human', kind: 'human', position: 'web-coder' });

  const settings = (slug: string) => {
    const p = h.position(slug);
    return { ...p, id: 0, slug: '', title: '', created_at: '', expertise: h.tagsOf('position', p.id),
      workdirs: h.positionWorkdirs(p.id).map(grant => grant.path) };
  };

  // ── clone: everything but the ID and title, nothing of the people or side-context ──
  const result = bossTool('position_clone', { source: 'web-coder', slug: 'api-coder', title: 'API coder' });
  assert.deepEqual(result, { position: 'api-coder', title: 'API coder', cloned_from: 'web-coder', shell_access_reset: false, folders_not_copied: 0 });
  const copy = h.position('api-coder');
  assert.equal(copy.title, 'API coder');
  assert.deepEqual(settings('api-coder'), settings('web-coder'));
  assert.deepEqual(settings('api-coder').workdirs, folders.slice().reverse(), 'extra folders keep their order');
  assert.deepEqual(h.workerModelPairs(copy).map(pair => pair.effort ?? null), ['high', null], 'effort is copied with each pair');
  assert.equal(copy.reports_to, h.position('lead').id);
  assert.equal(copy.project_id, h.project('web').id);
  assert.equal(copy.codex_sandbox, 'full');
  assert.deepEqual(h.occupants(copy.id), [], 'occupants stay with the source');
  assert.deepEqual(h.ctxList('position', copy.id), [], 'side-context stays with the source');
  assert.equal(h.positionWorkdirs(h.position('web-coder').id).length, 2, 'the source is unchanged');
  ok('clone copies kind, reporting line, project, prompt, rights, model pairs with effort, network, migration, Shell access, expertise and folders');

  // A legacy fixed account and model pair, and a free-text ID normalized as position_define would.
  h.definePosition({ slug: 'pinned', title: 'Pinned', account: 'claude', model: 'claude-opus-5-5' });
  bossTool('position_clone', { source: 'pinned', slug: '  Pinned Two ', title: ' Pinned two ' });
  assert.equal(h.position('pinned-two').title, 'Pinned two');
  assert.deepEqual([h.position('pinned-two').account_id, h.position('pinned-two').model], [claude, 'claude-opus-5-5']);
  ok('a fixed account/model is copied and the ID is normalized like position_define');

  // Grants are copied only for someone who could make them: Shell access and extra folders.
  const agentCopy = agentTool('position_clone', { source: 'web-coder', slug: 'agent-copy', title: 'Agent copy' });
  assert.equal(agentCopy.shell_access_reset, true);
  assert.equal(agentCopy.folders_not_copied, 2);
  assert.equal(h.position('agent-copy').codex_sandbox, null);
  assert.deepEqual(h.positionWorkdirs(h.position('agent-copy').id), [], 'an agent cannot create a role carrying a human-granted folder');
  assert.equal(h.position('agent-copy').network, 0, 'other settings still copy');
  ok('an agent manager\'s clone inherits Shell access, gets no extra folders, and says so');

  // A surface that may not set Shell access (a secondary company in Serve) resets it even for a human manager.
  const fenced = JSON.parse(callTool({ h, staffId: boss, shellAccess: false }, 'position_clone', { source: 'web-coder', slug: 'fenced-copy', title: 'Fenced copy' }));
  assert.deepEqual([fenced.shell_access_reset, fenced.folders_not_copied], [true, 0]);
  assert.equal(h.position('fenced-copy').codex_sandbox, null);
  assert.equal(h.positionWorkdirs(h.position('fenced-copy').id).length, 2, 'a person still copies folders');
  ok('a human manager\'s clone without Shell access authority resets it and keeps folders');

  // ── clone refusals ──
  const refusesClone = (args: object, pattern: RegExp, id = boss) => assert.throws(() => as(id)('position_clone', args), pattern);
  h.definePosition({ slug: 'closing', title: 'Closing', project: 'old' });
  h.defineProject({ by: boss, slug: 'old', status: 'complete' });
  const before = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM positions')!.n;
  refusesClone({ source: 'web-coder', slug: 'web-lead', title: 'X' }, /management rights/, helper);
  refusesClone({ source: 'web-coder', slug: 'api-coder', title: 'Again' }, /already exists/);
  refusesClone({ source: 'web-coder', slug: '---', title: 'No ID' }, /needs an ID/);
  refusesClone({ source: 'web-coder', slug: 'blank', title: '  ' }, /needs a title/);
  refusesClone({ source: 'missing', slug: 'blank', title: 'Blank' }, /No such position/);
  refusesClone({ source: 'closing', slug: 'closing-two', title: 'Closing two' }, /complete/);
  bossTool('position_delete', { slug: 'pinned-two' });
  refusesClone({ source: 'web-coder', slug: 'pinned-two', title: 'Reuse' }, /removed and its slug is reserved/);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM positions')!.n, before);
  ok('clone refuses non-managers, taken or removed IDs, blank input, unknown sources and complete projects, creating nothing');

  // ── delete ──
  const refusesDelete = (slug: string, pattern: RegExp) => assert.throws(() => bossTool('position_delete', { slug }), pattern);
  refusesDelete('staffer', /differ from the expected list/);
  refusesDelete('lead', /differ from the expected list/);
  h.unseat(clerk, 'staffer');
  bossTool('position_delete', { slug: 'staffer' });
  assert.throws(() => h.position('staffer'), /No such position/);
  h.unseat(agent, 'lead');
  refusesDelete('lead', /Reassign the reporting line of/);
  for (const slug of ['agent-copy', 'fenced-copy']) h.definePosition({ slug, reports_to: '' });
  h.definePosition({ slug: 'api-coder', reports_to: '' });
  h.unseat(h.staff('pool-human').id, 'web-coder');
  h.definePosition({ slug: 'web-coder', reports_to: '' });
  bossTool('position_delete', { slug: 'lead' });
  assert.throws(() => h.position('lead'), /No such position/);
  ok('delete removes vacant roles and refuses occupied roles and roles others report to');

  // ── secondary companies: clone is a record write; delete stays vacant-only unless the company is scheduled here ──
  assert.equal(secondaryAllows('POST /api/tool/:name', 'position_clone', { source: 'a', slug: 'b', title: 'B' }), true);
  assert.equal(secondaryAllows('POST /api/tool/:name', 'position_delete', { slug: 'a' }), true);
  assert.equal(secondaryAllows('POST /api/tool/:name', 'position_delete', { slug: 'a', expected_occupants: ['x'] }), false);
  assert.equal(secondaryAllows('POST /api/tool/:name', 'position_delete', { slug: 'a', expected_occupants: ['x'] }, true), true);
  ok('secondary rules: clone allowed, vacant delete allowed, occupied delete only where scheduled');
} finally {
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`role-clone: ${count} passed`);

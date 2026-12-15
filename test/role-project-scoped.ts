// T-309: binding a role's project through the company-scoped strict management write path.
// Synthetic SQLite only: two companies whose projects share local IDs, an exact-true write/outcome policy, no Host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { CompanyContext } from '../src/company.ts';
import { CompanyRegistry } from '../src/company-registry.ts';
import { CompanyGateway } from '../src/company-gateway.ts';
import { parseManagedCommand, describeMutation } from '../src/management-writes.ts';

const root = fs.mkdtempSync(join(tmpdir(), 'harness-role-project-scoped-')), homes = new Map<string, Harness>();
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);
let grantValue: unknown = true, outcomeAllowed = true, extra: ((g: any) => boolean) | null = null;
const seen: any[] = [];
const policy = (g: any) => { assert.ok(Object.isFrozen(g)); if (g.project) assert.ok(Object.isFrozen(g.project)); seen.push(g);
  return (g.phase !== 'outcome' || outcomeAllowed) && (!extra || extra(g)) ? grantValue as boolean : false; };
const auth = (c: unknown) => c === 'synthetic' ? { id: 'operator-principal', staff: { alpha: 'operator', beta: 'operator' } } : null;
try {
  for (const id of ['alpha', 'beta']) {
    const home = join(root, id); fs.mkdirSync(home);
    const h = new Harness(new DB(new CompanyContext(home, id)));
    h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true }); h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
    h.definePosition({ slug: 'same-role', title: 'Same role' });
    const by = h.staff('operator').id;
    h.defineProject({ slug: 'shared', name: `${id} shared`, by });
    h.defineProject({ slug: `${id}-only`, name: `${id} only`, by });   // id 2 in both companies, different slugs
    homes.set(id, h);
  }
  const alpha = homes.get('alpha')!, beta = homes.get('beta')!;
  assert.equal(alpha.project('alpha-only').id, beta.project('beta-only').id);
  const registry = new CompanyRegistry('fixture-v1', [...homes].map(([id, h]) => ({ id, label: id, home: h.context.home, enabled: true, principals: ['operator-principal'] })));
  const gateway = new CompanyGateway(registry, homes, auth, async () => { throw Error('legacy writer must not run'); }, { managementWrites: { authorize: policy } });
  const bind = (company: string, project: string, slug = 'same-role') => gateway.action('synthetic', company, { name: 'position_define', args: { slug, title: 'Same role', project } });
  const lastWrite = () => seen.filter(g => g.phase === 'write').at(-1);
  const outcome = (action: { origin: { request: string } }) => gateway.outcomes('synthetic').find(x => x.request === action.origin.request) as any;
  const bound = (h: Harness) => h.position('same-role').project_id;

  // ── descriptors: absent unless `project` is named; directional from/to ──
  const scope = (h: Harness, args: Record<string, unknown>) => describeMutation(h, parseManagedCommand({ name: 'position_define', args: { slug: 'same-role', ...args } }));
  assert.ok(!Object.hasOwn(scope(alpha, { title: 'x' }), 'project'));
  assert.ok(!Object.hasOwn(describeMutation(alpha, parseManagedCommand({ name: 'project_define', args: { slug: 'shared', name: 'n' } })), 'project'));
  for (const bad of ['P:shared', 'Shared', 'shared-', ' shared'])
    assert.throws(() => bind('alpha', bad), /denied/, bad);   // only a canonical slug is admitted
  ok('descriptor unchanged without project; non-canonical project slugs denied before execution');

  // ── bind, rebind, clear ──
  let action = bind('alpha', 'shared'); await action.execute();
  assert.deepEqual(lastWrite().project, { from: null, to: { key: 'shared', id: 1 } });
  assert.deepEqual(lastWrite().fields, ['project', 'slug', 'title']);
  assert.equal(outcome(action).ok, true); assert.equal(bound(alpha), 1); assert.equal(bound(beta), null);
  action = bind('alpha', 'alpha-only'); await action.execute();
  const forward = lastWrite().project;
  assert.deepEqual(forward, { from: { key: 'shared', id: 1 }, to: { key: 'alpha-only', id: 2 } });
  assert.equal(bound(alpha), 2);
  assert.notDeepEqual(scope(alpha, { project: 'shared' }).project, forward);   // the reverse rebind is distinguishable
  assert.deepEqual(scope(alpha, { project: 'shared' }).project, { from: { key: 'alpha-only', id: 2 }, to: { key: 'shared', id: 1 } });
  action = bind('alpha', ''); await action.execute();
  assert.deepEqual(lastWrite().project, { from: { key: 'alpha-only', id: 2 }, to: null });
  assert.equal(outcome(action).ok, true); assert.equal(bound(alpha), null);
  assert.deepEqual(scope(alpha, { project: '' }).project, { from: null, to: null });   // clearing a company-wide role is still explicit
  ok('bind, rebind and explicit clear carry directional from/to in the write grant');

  // ── exact-true write and outcome grants ──
  grantValue = 1; assert.throws(() => bind('alpha', 'shared')); grantValue = true;
  assert.equal(bound(alpha), null);
  action = bind('alpha', 'shared'); outcomeAllowed = false; await action.execute();
  assert.equal(gateway.outcomes('synthetic').some(x => x.request === action.origin.request), false); outcomeAllowed = true;
  assert.equal(outcome(action).ok, true); assert.equal(bound(alpha), 1);
  assert.deepEqual(seen.filter(g => g.phase === 'outcome').at(-1).project, { from: null, to: { key: 'shared', id: 1 } });
  ok('write needs exactly true; a refused outcome grant hides the result without undoing it');

  // ── other company: slug resolves only in the bound company; colliding local IDs do not cross over ──
  extra = g => g.company === 'beta' && g.project?.to?.id === 2;   // a grant for beta's project 2 (beta-only)
  assert.throws(() => bind('alpha', 'alpha-only'));   // alpha's project 2 is a different project
  assert.throws(() => bind('alpha', 'beta-only'));
  extra = null;
  action = bind('alpha', 'beta-only'); assert.deepEqual(lastWrite().project.to, { key: 'beta-only', id: null });
  await action.execute();
  assert.deepEqual([outcome(action).ok, outcome(action).error], [false, 'Action failed']);
  assert.equal(bound(alpha), 1); assert.equal(bound(beta), null);
  action = bind('beta', 'beta-only'); await action.execute();
  assert.deepEqual(lastWrite().project, { from: null, to: { key: 'beta-only', id: 2 } }); assert.equal(lastWrite().company, 'beta');
  assert.equal(bound(beta), 2); assert.equal(bound(alpha), 1);
  ok('another company\'s project cannot be bound; same local ID in another company is not the same grant');

  // ── targets that change between prepare and execute are denied ──
  action = bind('alpha', 'alpha-only');
  alpha.db.run(`UPDATE positions SET project_id=NULL WHERE slug='same-role'`);   // prior binding moved
  await assert.rejects(action.execute()); assert.equal(bound(alpha), null);
  action = bind('alpha', 'later');                                             // requested project appears
  alpha.defineProject({ slug: 'later', name: 'Later', by: alpha.staff('operator').id });
  await assert.rejects(action.execute()); assert.equal(bound(alpha), null);
  action = bind('alpha', 'shared');                                            // requested project replaced under the same slug
  alpha.db.run(`UPDATE projects SET slug='shared-old' WHERE slug='shared'`); alpha.defineProject({ slug: 'shared', name: 'New shared', by: alpha.staff('operator').id });
  await assert.rejects(action.execute()); assert.equal(bound(alpha), null);
  ok('prior binding, new project or a re-pointed slug changing before execution is denied');

  // ── existing domain validation still runs: a complete project cannot be newly bound ──
  alpha.defineProject({ slug: 'later', status: 'complete', by: alpha.staff('operator').id });
  action = bind('alpha', 'later'); await action.execute();
  assert.equal(outcome(action).ok, false); assert.equal(bound(alpha), null);
  ok('complete project refused through the tool, rolled back as a normalized failure');
  console.log(`${count} scoped role project groups PASS`);
} finally {
  for (const h of homes.values()) h.db.raw.close();
  fs.rmSync(root, { recursive: true, force: true });
}

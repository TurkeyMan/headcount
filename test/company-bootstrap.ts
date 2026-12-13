// Application exists ONLY in this fixture. Every Harness is constructed here under an owned temp root.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { planBootstrap, renderBootstrapPlan } from '../src/company-bootstrap.ts';
import type { Manifest, Origins, Plan, Snapshot } from '../src/company-bootstrap.ts';
import { bootstrapSnapshot } from '../src/company-bootstrap-snapshot.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = realpathSync.native(mkdtempSync(join(process.cwd(), '..', '.t113-fixture-')));
const harnesses = new Map<string, Harness>();
const manifest: Manifest = { version: 1, synthetic: true, revision: 'synthetic-v1', companies: [] };
const origins: Origins = [];
const save = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value, null, 2) + '\n');
let checks = 0;
function rejection(label: string, change: (m: Manifest, s: Snapshot[], o: Origins) => void, pattern?: RegExp) {
  const m = structuredClone(manifest), s = [...harnesses.values()].map(bootstrapSnapshot), o = structuredClone(origins);
  change(m, s, o);
  if (pattern) assert.throws(() => planBootstrap(m, s, o), pattern);
  else assert.throws(() => planBootstrap(m, s, o));
  checks++;
  console.log(`PASS reject ${label}`);
}

// Not exported and cannot receive an arbitrary Harness/home/manifest path.
function applyFixture(plan: Plan) {
  for (const c of plan.companies) {
    const h = harnesses.get(c.companyId)!;
    assert.equal(h.context.home, join(root, c.companyId)); assert.equal(c.home, h.context.home);
    const by = h.staff(c.actor).id;
    h.db.tx(() => {
      for (const p of c.projects) {
        if (p.action === 'create') h.defineProject({ by, slug: p.slug, name: p.name, description: p.description, lead: p.lead });
        const milestones = new Map<string, number>();
        for (const m of p.milestones) {
          if (m.action === 'create') h.setMilestone({ by, project: p.slug, title: m.title });
          const row = h.db.get<{id:number}>('SELECT id FROM milestones WHERE project_id=? AND title=?', h.project(p.slug).id, m.title)!;
          milestones.set(m.key, row.id);
        }
        const tickets = new Map<string, number>();
        for (const t of p.tickets) {
          const id = t.action === 'keep' ? t.existingId! : h.createTicket({ by, project: p.slug, title: t.title,
            brief: t.brief, owner: t.owner, assignee: t.assignee,
            milestone: t.milestone ? milestones.get(t.milestone) : undefined,
            workdirs: t.workdirs, depends_on: t.dependsOn.map(k => tickets.get(k)!),
            items: t.checks.map(text => ({ kind: 'check', text })) });
          tickets.set(t.key, id);
        }
      }
    });
  }
}
try {
  for (const companyId of ['alpha', 'beta']) {
    const home = join(root, companyId), repo = join(root, `repo-${companyId}`);
    mkdirSync(home); mkdirSync(join(home, 'homes')); mkdirSync(repo); mkdirSync(join(repo, 'src'));
    const h = new Harness(new DB(new CompanyContext(home, companyId))); harnesses.set(companyId, h);
    h.definePosition({ slug: 'principal', title: 'Synthetic principal', can_manage: true });
    h.definePosition({ slug: 'worker', title: 'Synthetic worker', reports_to: 'principal' });
    h.hire({ handle: 'operator', kind: 'human', position: 'principal' });
    h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    manifest.companies.push({ registration: { id: companyId, label: `Synthetic ${companyId}`, home,
      enabled: true, principals: ['fixture-operator'] }, principalId: 'fixture-operator', actor: 'operator',
      workload: 'Synthetic planning fixture only; actual workload unknown.', projects: [{ slug: 'same-project',
        name: `Synthetic ${companyId} project`, description: 'Disposable project using current records.', lead: 'operator',
        milestones: [{ key: 'first', title: 'Synthetic milestone' }], tickets: [
          { key: 'b-followup', title: 'Synthetic followup', brief: 'Follow synthetic initial work.', owner: 'operator', assignee: 'worker',
            milestone: 'first', dependsOn: ['a-initial'], workdirs: [], checks: ['Synthetic followup accepted.'] },
          { key: 'a-initial', title: 'Synthetic initial work', brief: `Synthetic ${companyId} outcome.`, owner: 'operator', assignee: 'worker',
            milestone: 'first', dependsOn: [], workdirs: [join(repo, 'src')], checks: ['Synthetic outcome accepted.'] }
        ] }] });
    origins.push({ companyId, projectSlug: 'same-project', ticketKey: 'a-initial', path: repo,
      authorizationRef: `synthetic-operator:${companyId}:same-project:a-initial` });
  }
  const before = [...harnesses.values()].map(bootstrapSnapshot);
  symlinkSync(join(root, 'alpha'), join(root, 'aliased-home'), 'junction');
  symlinkSync(join(root, 'repo-alpha'), join(root, 'aliased-repo'), 'junction');
  symlinkSync(join(root, 'repo-beta'), join(root, 'repo-alpha', 'foreign-link'), 'junction');
  const immutable = JSON.stringify([manifest, before, origins]);
  const initial = planBootstrap(manifest, before, origins), bytes = renderBootstrapPlan(initial);
  assert.equal(renderBootstrapPlan(planBootstrap(manifest, before, origins)), bytes);
  assert.equal(JSON.stringify([manifest, before, origins]), immutable);
  assert.deepEqual([...harnesses.values()].map(bootstrapSnapshot), before);
  const reversed = structuredClone(manifest); reversed.companies.reverse();
  for (const c of reversed.companies) c.projects[0].tickets.reverse();
  assert.equal(renderBootstrapPlan(planBootstrap(reversed, [...before].reverse(), [...origins].reverse())), bytes);
  console.log('PASS deterministic ordered plan, unchanged inputs and unchanged current records'); checks++;
  save('manifest.json', manifest); save('snapshots-before.json', before); save('authorized-origins.json', origins);
  writeFileSync(join(root, 'dry-run-before.json'), bytes);

  rejection('missing identity', m => { m.companies[0].registration.id = ''; });
  rejection('missing workload', m => { m.companies[0].workload = ''; });
  rejection('missing principal', m => { m.companies[0].principalId = 'unknown'; }, /access denied/);
  rejection('disabled company', m => { m.companies[0].registration.enabled = false; }, /access denied/);
  rejection('duplicate stable ID', m => { m.companies[1].registration.id = 'alpha'; });
  rejection('duplicate home', m => { m.companies[1].registration.home = m.companies[0].registration.home; }, /overlapping/);
  rejection('nested home', m => { m.companies[1].registration.home = join(m.companies[0].registration.home, 'homes'); }, /overlapping/);
  rejection('relative home', m => { m.companies[0].registration.home = 'relative'; });
  rejection('aliased home', m => { m.companies[0].registration.home = join(root, 'aliased-home'); }, /canonical/);
  rejection('nonexistent home', m => { m.companies[0].registration.home = join(root, 'missing'); });
  rejection('snapshot company omitted', (_m, s) => { s.shift(); }, /missing company snapshot/);
  rejection('foreign snapshot home', (_m, s) => { s[0].home = s[1].home; }, /snapshot home mismatch/);
  rejection('missing lead', m => { m.companies[0].projects[0].lead = 'unknown'; }, /missing active staff/);
  rejection('inactive assignee', (_m, s) => { s[0].staff.find(x => x.handle === 'worker')!.status = 'paused'; });
  rejection('missing owner', m => { m.companies[0].projects[0].tickets[0].owner = 'unknown'; });
  rejection('duplicate project', m => { m.companies[0].projects.push(m.companies[0].projects[0]); });
  rejection('duplicate milestone', m => { m.companies[0].projects[0].milestones.push(m.companies[0].projects[0].milestones[0]); });
  rejection('duplicate ticket', m => { m.companies[0].projects[0].tickets.push(m.companies[0].projects[0].tickets[0]); });
  rejection('missing milestone', m => { m.companies[0].projects[0].tickets[0].milestone = 'unknown'; });
  rejection('missing dependency', m => { m.companies[0].projects[0].tickets[0].dependsOn = ['unknown']; });
  rejection('dependency cycle', m => { m.companies[0].projects[0].tickets[1].dependsOn = ['b-followup']; }, /cycle/);
  rejection('missing grant origin', (_m, _s, o) => { o.shift(); }, /unauthorized workdir/);
  rejection('copied grant from colliding company IDs', m => {
    m.companies[0].projects[0].tickets[1].workdirs = m.companies[1].projects[0].tickets[1].workdirs;
  }, /unauthorized workdir/);
  rejection('ticket grant origin mismatch', (_m, _s, o) => { o[0].ticketKey = 'b-followup'; }, /unauthorized workdir/);
  rejection('project grant origin mismatch', (_m, _s, o) => { o[0].projectSlug = 'other'; });
  rejection('relative workdir', m => { m.companies[0].projects[0].tickets[1].workdirs = ['relative']; });
  rejection('aliased workdir', m => { m.companies[0].projects[0].tickets[1].workdirs = [join(root, 'aliased-repo', 'src')]; }, /aliased/);
  rejection('nested alias to foreign workdir', m => { m.companies[0].projects[0].tickets[1].workdirs = [join(root, 'repo-alpha', 'foreign-link', 'src')]; }, /aliased/);
  rejection('aliased origin', (_m, _s, o) => { o[0].path = join(root, 'aliased-repo'); }, /aliased/);
  rejection('traversal outside approved origin', m => { m.companies[0].projects[0].tickets[1].workdirs = [join(root, 'repo-alpha', '..', 'repo-beta')]; });
  rejection('cross-company origin overlap', (_m, _s, o) => { o[1].path = o[0].path; }, /cross-company/);
  rejection('private home origin', (_m, _s, o) => { o[0].path = join(root, 'alpha'); }, /overlaps company home/);
  rejection('parent of private homes origin', (_m, _s, o) => { o[0].path = root; }, /overlaps company home/);
  rejection('unknown fields cannot add schema', m => { (m.companies[0].projects[0] as any).repos = []; });

  applyFixture(initial);
  const after = [...harnesses.values()].map(bootstrapSnapshot);
  const second = planBootstrap(manifest, after, origins);
  assert.ok(second.companies.every(c => c.projects.every(p => p.action === 'keep' &&
    p.milestones.every(m => m.action === 'keep') && p.tickets.every(t => t.action === 'keep'))));
  applyFixture(second);
  assert.deepEqual([...harnesses.values()].map(bootstrapSnapshot), after);
  const [a, b] = [...harnesses.values()];
  assert.equal(a.project('same-project').id, b.project('same-project').id);
  assert.equal(a.staff('worker').id, b.staff('worker').id);
  assert.equal(a.position('worker').id, b.position('worker').id);
  assert.equal(after[0].tickets[0].id, after[1].tickets[0].id);
  for (const [h, other] of [[a, b], [b, a]]) {
    const granted = h.grantedDirs(h.staff('worker').id);
    assert.deepEqual(granted, [join(root, `repo-${h.context.id}`, 'src')]);
    assert.ok(!granted.includes(join(root, `repo-${other.context.id}`, 'src')));
    seedModelCatalog(h, 'claude', 'claude-opus-5-5');
    const session = h.queuePrompt(h.staff('worker').id, 'Synthetic unused prompt', { ticket_id: after[0].tickets[0].id });
    assert.ok(!h.writableDirs(session).includes(join(root, `repo-${other.context.id}`, 'src')));
  }
  console.log('PASS apply twice via existing APIs: colliding project/ticket/staff/role IDs, no duplicate records or crossed grants'); checks++;
  rejection('existing project conflict', m => { m.companies[0].projects[0].name = 'Changed'; }, /differs/);
  rejection('closed project', (_m, s) => { s[0].projects[0].status = 'done'; }, /differs/);
  rejection('closed milestone', (_m, s) => { s[0].milestones[0].status = 'done'; }, /differs/);
  rejection('existing milestone due date', (_m, s) => { s[0].milestones[0].due_at = '2030-01-01'; }, /differs/);
  rejection('existing ticket conflict', m => { m.companies[0].projects[0].tickets[0].brief = 'Changed'; }, /differs/);
  rejection('existing ticket ambiguity', (_m, s) => { s[0].tickets.push(s[0].tickets[0]); }, /ambiguous/);
  rejection('existing milestone ambiguity', (_m, s) => { s[0].milestones.push(s[0].milestones[0]); }, /ambiguous/);
  rejection('existing dependency conflict', (_m, s) => { s[0].tickets[1].dependsOn = []; }, /differs/);
  save('snapshots-after.json', after); save('dry-run-after.json', second);
  save('result.json', { checks, node: process.version, platform: process.platform, base: '5471268b28eef8bfe5b40bccc6211775a0c28602',
    synthetic: true, processOrProviderStarted: false, productionApplied: false });
  console.log(`PASS ${checks} bootstrap checks; retained evidence ${root}`);
} finally { for (const h of harnesses.values()) h.db.raw.close(); }

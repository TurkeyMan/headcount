// Session home teardown: links never followed, worktrees pruned by Git in approved repositories, ended homes swept durably.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = fs.mkdtempSync(join(tmpdir(), 'harness-home-cleanup-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { DB } = await import('../src/db.ts');
const { seedModelCatalog } = await import('./fixtures/model-catalog.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { ManagedWorktrees } = await import('../src/managed-worktrees.ts');
const { callTool } = await import('../src/tools.ts');
const { HOME_GRACE_MS, planWorktrees, sweepHomes, tearDownHome } = await import('../src/home-cleanup.ts');

let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);
const later = () => Date.now() + HOME_GRACE_MS + 60_000;
const outside = fs.mkdtempSync(join(tmpdir(), 'harness-home-cleanup-outside-'));   // stands in for the live checkout
fs.writeFileSync(join(outside, 'live-package.js'), 'must survive');

const opened: InstanceType<typeof Harness>[] = [];
function fixture() {
  const base = fs.mkdtempSync(join(root, 'company-'));
  const h = new Harness(new DB(join(base, 'harness.db')));
  opened.push(h);
  h.defineAccount({ name: 'claude', default_model: 'claude-opus-5-5' });
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
  h.hire({ handle: 'owner', kind: 'human', position: 'manager' });
  h.hire({ handle: 'worker', kind: 'agent', position: 'coder', manager: 'owner' });
  const homes = join(base, 'homes');
  fs.mkdirSync(homes, { recursive: true });
  const call = (by: string, name: string, args: Record<string, unknown> = {}, sessionId?: number) =>
    String(callTool({ h, staffId: h.staff(by).id, ...(sessionId ? { sessionId } : {}) }, name, args));
  return { h, base, homes, call };
}

/** A session that has run: its home exists and is recorded, as the host leaves it at dispatch. */
function started(h: InstanceType<typeof Harness>, homes: string, handle = 'worker', status = 'idle', ticket?: number) {
  const sid = h.queuePrompt(h.staff(handle).id, 'work', ticket ? { ticket_id: ticket } : {});
  const home = join(homes, `S-${sid}-${handle}`);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(join(home, 'AGENTS.md'), 'guidance');
  h.db.run('UPDATE sessions SET status=?, prompt=NULL, home_dir=? WHERE id=?', status, home, sid);
  return { sid, home };
}

{
  // Windows junctions and symlinks in a home are unlinked, never followed; a home that is itself a link only loses the link.
  const { h, homes } = fixture();
  const { home } = started(h, homes, 'worker', 'done');
  fs.mkdirSync(join(home, 'repo'));
  fs.symlinkSync(outside, join(home, 'repo', 'node_modules'), 'junction');
  assert.ok(fs.existsSync(join(home, 'repo', 'node_modules', 'live-package.js')), 'fixture junction reaches outside');
  assert.equal(tearDownHome(h, home).removed, true);
  assert.ok(!fs.existsSync(home));
  assert.deepEqual(fs.readdirSync(outside), ['live-package.js']);
  const linked = started(h, homes, 'worker', 'done');
  fs.rmSync(linked.home, { recursive: true });
  fs.symlinkSync(outside, linked.home, 'junction');
  assert.equal(tearDownHome(h, linked.home).removed, true);
  assert.ok(!fs.existsSync(linked.home) && fs.existsSync(join(outside, 'live-package.js')));
  ok('junctions and symlinks in or as a home are unlinked without touching their targets');
}

{
  // Linked worktrees: Git prunes them in approved repositories only, after the home is gone; nothing outside the home is deleted by hand.
  const { h, homes } = fixture();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  const repoAt = (prefix: string) => {
    const repo = fs.mkdtempSync(join(root, prefix));
    git(repo, 'init', '-q'); fs.writeFileSync(join(repo, 'f.txt'), 'f'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
    return repo;
  };
  const registrations = (repo: string) => git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length;
  const approve = (...dirs: string[]) => {
    const t = h.createTicket({ by: h.staff('owner').id, title: `Approved ${dirs.length}` });
    h.db.run("UPDATE tickets SET workdirs=?, status='done' WHERE id=?", JSON.stringify(dirs), t);
  };
  const repo = repoAt('repo-'), stranger = repoAt('stranger-');
  approve(repo);
  const { home } = started(h, homes, 'worker', 'done');
  git(repo, 'worktree', 'add', '-q', '-b', 'topic', join(home, 'wt'));
  fs.writeFileSync(join(home, 'wt', 'work.txt'), 'w'); git(join(home, 'wt'), 'add', '.'); git(join(home, 'wt'), 'commit', '-qm', 'work');
  fs.symlinkSync(outside, join(home, 'wt', 'node_modules'), 'junction');
  git(stranger, 'worktree', 'add', '-q', join(home, 'stranger-wt'));
  assert.equal(registrations(repo), 2);
  const t = tearDownHome(h, home);
  assert.equal(t.removed, true);
  assert.deepEqual(t.detached, [join(home, 'wt')]);
  assert.deepEqual(t.untrusted, [join(home, 'stranger-wt')]);
  assert.deepEqual(t.pruneFailed, []);
  assert.equal(registrations(repo), 1, 'the approved repository has no stale registration');
  assert.match(git(repo, 'log', '--oneline', 'topic'), /work/, 'the branch and its commits stay in the repository');
  assert.equal(registrations(stranger), 2, 'an unapproved repository is not touched');
  assert.ok(fs.existsSync(join(stranger, '.git', 'worktrees')), 'its registration is left for Git or its owner');
  assert.ok(fs.existsSync(join(outside, 'live-package.js')));

  // Forged metadata: a checkout's .git file and a matching back-pointer are not authority to delete anything outside the home.
  const forge = fs.mkdtempSync(join(root, 'forge-'));
  approve(forge);
  const forged = started(h, homes, 'worker', 'done');
  fs.mkdirSync(join(forged.home, 'fake'));
  fs.mkdirSync(join(forge, 'worktrees', 'x'), { recursive: true });
  fs.writeFileSync(join(forged.home, 'fake', '.git'), `gitdir: ${join(forge, 'worktrees', 'x')}\n`);
  fs.writeFileSync(join(forge, 'worktrees', 'x', 'gitdir'), join(forged.home, 'fake', '.git') + '\n');
  fs.writeFileSync(join(forge, 'worktrees', 'x', 'precious'), 'keep');
  const f = tearDownHome(h, forged.home);
  assert.equal(f.removed, true);
  assert.equal(f.pruneFailed!.length, 1, 'Git refuses a folder that is not a repository');
  assert.deepEqual(fs.readdirSync(join(forge, 'worktrees', 'x')).sort(), ['gitdir', 'precious'], 'the external folder is unchanged');

  // A repository in the home that still has a worktree outside it refuses removal.
  const other = started(h, homes, 'worker', 'done');
  const inner = join(other.home, 'clone');
  git(other.home, 'clone', '-q', repo, inner);
  const external = join(fs.mkdtempSync(join(root, 'ext-')), 'wt');
  git(inner, 'worktree', 'add', '-q', external);
  assert.throws(() => tearDownHome(h, other.home), /owns the worktree .* outside the home/);
  assert.ok(fs.existsSync(join(inner, 'f.txt')) && fs.existsSync(join(external, 'f.txt')), 'nothing removed when refused');

  // The physical boundary is checked before any survey or change: a home outside the root, or reached through a link, is refused.
  const stray = join(fs.mkdtempSync(join(root, 'stray-')), 'S-1-gone');
  fs.mkdirSync(stray);
  git(repo, 'worktree', 'add', '-q', join(stray, 'wt'));
  assert.throws(() => planWorktrees(stray, homes, [repo]), /is not inside/);
  const viaLink = join(homes, 'S-77777-linked');
  fs.symlinkSync(join(stray, '..'), viaLink, 'junction');
  assert.throws(() => planWorktrees(join(viaLink, 'S-1-gone'), homes, [repo]), /resolves outside/);
  try { fs.unlinkSync(viaLink); } catch { fs.rmdirSync(viaLink); }   // the link only
  assert.equal(registrations(repo), 2, 'the stray worktree stays registered');

  // Worker deletion goes through the same checks: a recorded home outside the homes folder is reported and left alone.
  h.hire({ handle: 'gone', kind: 'agent', position: 'coder', manager: 'owner' });
  h.db.run(`INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at,ended_at) VALUES (?,?,?,?,?,?)`,
    h.staff('gone').id, 'done', stray, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
  const deleted = h.deleteWorker(h.staff('owner').id, 'gone');
  assert.ok(deleted.files_failed?.some(x => x.startsWith(stray) && /is not inside/.test(x)), JSON.stringify(deleted.files_failed));
  assert.ok(fs.existsSync(join(stray, 'wt', 'f.txt')));
  assert.equal(registrations(repo), 2, 'nothing was pruned for a home that was not removed');
  ok('worktrees are pruned by Git in approved repositories only; forged, unapproved and out-of-root cases leave outside files unchanged');
}

{
  // A prune that fails, or never runs because the process exits right after the removal, is recorded and retried after a restart.
  const { h, homes } = fixture();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  const repoAt = (prefix: string) => {
    const repo = fs.mkdtempSync(join(root, prefix));
    git(repo, 'init', '-q'); fs.writeFileSync(join(repo, 'f.txt'), 'f'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
    return repo;
  };
  const broken = repoAt('broken-'), interrupted = repoAt('interrupted-'), vanished = repoAt('vanished-');
  const t = h.createTicket({ by: h.staff('owner').id, title: 'Approved repositories' });
  h.db.run("UPDATE tickets SET workdirs=?, status='done' WHERE id=?", JSON.stringify([broken, interrupted, vanished]), t);
  const pending = () => h.db.all<{ repo: string; attempts: number }>('SELECT repo, attempts FROM worktree_prunes ORDER BY repo');
  const admin = (repo: string) => fs.existsSync(join(repo, '.git', 'worktrees')) ? fs.readdirSync(join(repo, '.git', 'worktrees')) : [];

  const a = started(h, homes, 'worker', 'done');
  git(broken, 'worktree', 'add', '-q', join(a.home, 'wt'));
  const config = join(broken, '.git', 'config'), good = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, good + '[broken\n');                       // Git now fails on this repository
  const failed = tearDownHome(h, a.home);
  assert.equal(failed.removed, true);
  assert.equal(failed.pruneFailed!.length, 1);
  assert.ok(!fs.existsSync(a.home), 'the home is gone, so the disk sweep can no longer find it');
  assert.deepEqual(admin(broken), ['wt'], 'the registration is still there');

  // An exit between removing the home and pruning: the row was written first, the prune never ran.
  const b = started(h, homes, 'worker', 'done');
  git(interrupted, 'worktree', 'add', '-q', join(b.home, 'wt'));
  const plan = planWorktrees(b.home, homes, [interrupted]);
  h.db.run('INSERT INTO worktree_prunes (repo,home,created_at) VALUES (?,?,?)', plan.repos[0], b.home, new Date().toISOString());
  fs.rmSync(b.home, { recursive: true, force: true });
  // A repository that has since disappeared has nothing left to prune.
  h.db.run('INSERT INTO worktree_prunes (repo,home,created_at) VALUES (?,?,?)', fs.realpathSync.native(join(vanished, '.git')), 'gone', new Date().toISOString());
  fs.rmSync(vanished, { recursive: true, force: true });
  assert.equal(pending().length, 3);

  const logs: string[] = [];
  const first = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: line => logs.push(line), sharedWorkdirs: [] });
  first['usageDue'] = Infinity;
  first.start();
  assert.deepEqual(admin(interrupted), [], 'the interrupted prune ran at host start');
  assert.deepEqual(pending().map(p => p.repo), [fs.realpathSync.native(join(broken, '.git'))], 'only the failing repository is still pending');
  assert.ok(pending()[0].attempts >= 2);
  assert.ok(logs.some(l => /git worktree prune failed for .*broken-/.test(l)), 'the failure is logged');
  first['homesDue'] = 0; first.tick();
  assert.equal(logs.filter(l => /git worktree prune failed/.test(l)).length, 1, 'logged once, not on every sweep');
  await first.stop(0);

  fs.writeFileSync(config, good);                                     // the repository is repaired while Serve is down
  const second = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {}, sharedWorkdirs: [] });
  second['usageDue'] = Infinity;
  second.start();
  assert.deepEqual(pending(), [], 'cleared after the restart');
  assert.deepEqual(admin(broken), []);
  assert.equal(git(broken, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length, 1);
  await second.stop(0);
  ok('pending prunes are recorded before removal and retried across restarts until Git succeeds');
}

{
  // Retirement, pool removal and handovers end sessions. Shared homes wait for their last user.
  const { h, homes, call } = fixture();
  const retiree = started(h, homes);
  h.takeNotices(h.staff('worker').id);
  call('owner', 'staff_retire', { handle: 'worker' });
  assert.equal(h.session(retiree.sid).status, 'done');
  assert.equal(h.session(retiree.sid).keep_home, 0, 'retirement does not keep the home');
  assert.ok(fs.existsSync(retiree.home), 'the home waits out the grace period');
  assert.deepEqual(sweepHomes(h).removed, [], 'not before the grace period');
  assert.deepEqual(sweepHomes(h, later()).removed, [retiree.home]);

  h.hire({ handle: 'pool', kind: 'agent', position: 'coder', manager: 'owner' });
  const pooled = started(h, homes, 'pool');
  h.takeNotices(h.staff('pool').id);
  h.definePosition({ slug: 'temp', title: 'Temp', kind: 'worker', reports_to: 'manager' });
  h.hire({ handle: 'temp-a', kind: 'agent', position: 'temp', manager: 'owner' });
  const temp = started(h, homes, 'temp-a');
  h.takeNotices(h.staff('temp-a').id);
  call('owner', 'position_delete', { slug: 'temp', expected_occupants: ['temp-a'] });
  assert.equal(h.session(temp.sid).keep_home, 0, 'pool removal does not keep the home');
  assert.deepEqual(sweepHomes(h, later()).removed, [temp.home]);

  // Same-worker handover: the successor shares the home, so it stays until the successor ends.
  call('pool', 'handover_give', { brief: 'Everything is committed; the next step is to rerun the suite and post the result on the ticket.' }, pooled.sid);
  const successor = h.activeSession(h.staff('pool').id)!;
  assert.equal(successor.home_dir, pooled.home);
  assert.equal(h.session(pooled.sid).keep_home, 0, 'handover does not keep the home');
  assert.equal(h.session(pooled.sid).status, 'done');
  const shared = tearDownHome(h, pooled.home);
  assert.equal(shared.removed, false); assert.equal(shared.live, true);
  assert.deepEqual(sweepHomes(h, later()).removed, [], 'a live successor keeps the shared home');
  assert.ok(fs.existsSync(pooled.home));
  h.db.run("UPDATE sessions SET status='done', ended_at=? WHERE id=?", new Date().toISOString(), successor.id);
  assert.deepEqual(sweepHomes(h, later()).removed, [pooled.home]);

  ok('retire, pool removal and handover leave homes to be erased after the last session ends');
}

{
  // The sweep: failed and finished sessions, orphans, nothing live, nothing outside S-<id>-*, nothing an open ticket works in.
  const { h, homes } = fixture();
  const failed = started(h, homes, 'worker', 'failed');
  const done = started(h, homes, 'worker', 'done');
  const queued = h.queuePrompt(h.staff('worker').id, 'next');   // its home exists before the first turn records it
  const queuedHome = join(homes, `S-${queued}-worker`); fs.mkdirSync(queuedHome);
  h.hire({ handle: 'busy', kind: 'agent', position: 'coder', manager: 'owner' });
  const running = started(h, homes, 'busy', 'running');
  const orphan = join(homes, 'S-9999-ghost'); fs.mkdirSync(orphan); fs.writeFileSync(join(orphan, 'x'), 'x');
  const other = join(homes, 'external-claude'); fs.mkdirSync(other);
  const work = started(h, homes, 'worker', 'done');
  const t = h.createTicket({ by: h.staff('owner').id, title: 'Uses a home folder' });
  h.db.run('UPDATE tickets SET workdirs=? WHERE id=?', JSON.stringify([join(work.home, 'repo')]), t);
  h.db.run('UPDATE sessions SET ended_at=? WHERE id IN (?,?,?)', new Date(Date.now() - 2 * HOME_GRACE_MS).toISOString(), failed.sid, done.sid, work.sid);
  const first = sweepHomes(h);
  assert.deepEqual(first.removed.sort(), [done.home, failed.home].sort(), 'ended homes past their grace period; the fresh orphan waits');
  assert.deepEqual(first.kept, [{ home: work.home, why: `open ticket T-${t} works in it` }]);
  const old = new Date(Date.now() - 2 * HOME_GRACE_MS); fs.utimesSync(orphan, old, old);
  assert.deepEqual(sweepHomes(h).removed, [orphan]);
  for (const dir of [queuedHome, running.home, other, work.home]) assert.ok(fs.existsSync(dir), `${dir} is kept`);
  const budgeted = [started(h, homes, 'worker', 'failed'), started(h, homes, 'worker', 'failed')];
  const partial = sweepHomes(h, later(), undefined, -1);
  assert.equal(partial.more, true, 'an exhausted budget leaves the rest for the next tick');
  assert.deepEqual(partial.removed, []);
  assert.deepEqual(sweepHomes(h, later()).removed.sort(), budgeted.map(b => b.home).sort());
  ok('the sweep removes failed, finished and orphaned homes, never live ones, other folders, or open ticket workdirs');
}

{
  // Durable across restarts: a new host finds ended homes on disk at start and on its periodic tick, with no memory of earlier attempts.
  const { h, homes, call } = fixture();
  const ended = started(h, homes, 'worker', 'done');
  h.db.run('UPDATE sessions SET ended_at=? WHERE id=?', new Date(Date.now() - 2 * HOME_GRACE_MS).toISOString(), ended.sid);
  const logs: string[] = [];
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: line => logs.push(line), sharedWorkdirs: [] });
  host['usageDue'] = Infinity;
  host.start();
  assert.ok(!fs.existsSync(ended.home), 'removed at host start');
  assert.ok(logs.some(l => /removed 1 ended session home/.test(l)));
  const later2 = started(h, homes, 'worker', 'done');
  h.db.run('UPDATE sessions SET ended_at=? WHERE id=?', new Date(Date.now() - 2 * HOME_GRACE_MS).toISOString(), later2.sid);
  host.tick();
  assert.ok(fs.existsSync(later2.home), 'the periodic sweep waits for its interval');
  host['homesDue'] = 0;
  host.tick();
  assert.ok(!fs.existsSync(later2.home), 'removed by the periodic sweep');

  // Old callers can still end their session, and an old flag cannot skip immediate cleanup.
  const finishing = started(h, homes, 'worker', 'running');
  call('worker', 'session_end', { summary: 'Work delivered.', keep_home: true }, finishing.sid);
  const requested = h.session(finishing.sid);
  assert.equal(requested.end_requested, 1);
  assert.equal(requested.summary, 'Work delivered.');
  assert.equal(requested.keep_home, 0);
  h.db.run('UPDATE sessions SET keep_home=1 WHERE id=?', finishing.sid);
  host['finish'](h.session(finishing.sid));
  assert.ok(!fs.existsSync(finishing.home));
  assert.ok(h.session(finishing.sid).home_removed_at, 'the removal is recorded on the session');
  await host.stop(0);
  h.db.raw.close();
  ok('host start and its periodic tick erase ended homes found on disk; finish erases at once');
}

{
  // Managed worktree records are retired only after their home has been removed: a refused or shared home keeps them and its links.
  const { h, homes, call } = fixture();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  const managed = new ManagedWorktrees(h, { mirrorRoot: fs.mkdtempSync(join(root, 'mirrors-')), credentials: async () => 'unused', log: () => {} });
  const project = h.defineProject({ by: h.staff('owner').id, slug: 'managed', name: 'Managed' });
  const projectId = h.db.get<{ id: number }>('SELECT id FROM projects WHERE slug=?', 'managed')!.id;
  assert.ok(project);
  /** A managed worktree record as the tools leave it, with a junction out like a real node_modules. */
  const record = (sid: number, home: string) => {
    const wt = join(home, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(join(wt, '.git'), 'gitdir: elsewhere\n');
    fs.symlinkSync(outside, join(wt, 'node_modules'), 'junction');
    return h.db.insert(`INSERT INTO managed_worktrees (staff_id,session_id,project_id,account_id,repo_id,home,path,branch,base_ref,base,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, h.staff('worker').id, sid, projectId, 1, 'repo', home, wt, 'topic', 'main', 'abc', new Date().toISOString());
  };
  const removedAt = (id: number) => h.db.get<{ removed_at: string | null }>('SELECT removed_at FROM managed_worktrees WHERE id=?', id)!.removed_at;
  const past = new Date(Date.now() - 2 * HOME_GRACE_MS).toISOString();

  // Refused: the home holds a repository whose worktree lives outside it.
  const refused = started(h, homes, 'worker', 'done');
  const refusedRow = record(refused.sid, refused.home);
  const repo = fs.mkdtempSync(join(root, 'managed-repo-'));
  git(repo, 'init', '-q'); fs.writeFileSync(join(repo, 'f.txt'), 'f'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  git(refused.home, 'clone', '-q', repo, join(refused.home, 'clone'));
  git(join(refused.home, 'clone'), 'worktree', 'add', '-q', join(fs.mkdtempSync(join(root, 'managed-ext-')), 'wt'));
  // Removed: an ordinary ended home.
  const gone = started(h, homes, 'worker', 'done');
  const goneRow = record(gone.sid, gone.home);
  h.db.run('UPDATE sessions SET ended_at=? WHERE id IN (?,?)', past, refused.sid, gone.sid);

  const logs: string[] = [];
  const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: line => logs.push(line), sharedWorkdirs: [], managedWorktrees: managed });
  host['usageDue'] = Infinity;
  host.start();
  assert.ok(logs.some(l => /could not remove .*S-\d+-worker: .*owns the worktree/.test(l)), 'the refusal is reported');
  assert.equal(removedAt(refusedRow), null, 'a refused home keeps its managed record');
  assert.ok(fs.lstatSync(join(refused.home, 'wt', 'node_modules')).isSymbolicLink(), 'and its links');
  assert.ok(fs.existsSync(join(refused.home, 'wt', 'node_modules', 'live-package.js')));
  assert.ok(!fs.existsSync(gone.home));
  assert.ok(removedAt(goneRow), 'a removed home has its record retired');
  assert.ok(fs.existsSync(join(outside, 'live-package.js')));

  // Shared: a live handover successor keeps the home and its records, including through finish().
  const shared = started(h, homes);
  const sharedRow = record(shared.sid, shared.home);
  h.takeNotices(h.staff('worker').id);
  call('worker', 'handover_give', { brief: 'Everything is committed; the next step is to rerun the suite and post the result on the ticket.' }, shared.sid);
  host['finish'](h.session(shared.sid), 'handed over');
  assert.equal(removedAt(sharedRow), null);
  assert.ok(fs.lstatSync(join(shared.home, 'wt', 'node_modules')).isSymbolicLink());
  await host.stop(0);
  ok('managed worktree records are retired only after their home is removed; refused and shared homes keep records and links');
}

{
  // Upgrade a database that already supports durable cleanup and still has explicit legacy retention.
  const { h, base, homes } = fixture();
  const ended = ['done', 'failed'].map(status => started(h, homes, 'worker', status));
  const live = ['queued', 'running', 'idle'].map(status => {
    h.hire({ handle: status, kind: 'agent', position: 'coder', manager: 'owner' });
    return started(h, homes, status, status);
  });
  const external = join(homes, 'external-claude');
  fs.mkdirSync(external);
  fs.symlinkSync(outside, join(ended[0].home, 'node_modules'), 'junction');
  const past = new Date(Date.now() - 2 * HOME_GRACE_MS).toISOString();
  for (const { sid } of [...ended, ...live]) {
    h.db.run('UPDATE sessions SET keep_home=1, end_requested=1, summary=? WHERE id=?', 'Kept for inspection.', sid);
  }
  for (const { sid } of ended) h.db.run('UPDATE sessions SET ended_at=? WHERE id=?', past, sid);
  h.db.raw.close();

  const upgraded = new Harness(new DB(join(base, 'harness.db')));
  for (const { sid } of ended) assert.equal(upgraded.session(sid).keep_home, 0);
  for (const { sid } of live) assert.equal(upgraded.session(sid).keep_home, 1);

  const host = new Host(upgraded, { maxConcurrent: 0, debounceMs: 0, log: () => {}, sharedWorkdirs: [] });
  host['usageDue'] = Infinity;
  host.start();
  try {
    for (const { home, sid } of ended) {
      assert.ok(!fs.existsSync(home), `${home} was swept at startup`);
      assert.ok(upgraded.session(sid).home_removed_at);
    }
    for (const dir of [...live.map(s => s.home), external]) assert.ok(fs.existsSync(dir), `${dir} is kept`);
    assert.deepEqual(fs.readdirSync(outside), ['live-package.js'], 'the junction target survives');
  } finally {
    await host.stop(0);
    upgraded.db.raw.close();
  }
  ok('opening an old database clears ended retention and startup sweeps those homes safely');
}

for (const h of opened) { try { h.db.raw.close(); } catch { /* already closed */ } }
for (const dir of [root, outside]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

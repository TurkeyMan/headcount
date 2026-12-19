// Serve-managed repository mirrors and the worktree_create / worktree_fetch / worktree_remove tools, against local bare remotes.
import './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { projectForgeRepositories, setProjectForgeRepository, setVerifiedGithubToken } from '../src/forge-config.ts';
import { Harness } from '../src/harness.ts';
import { GithubForge } from '../src/github-forge.ts';
import { GithubTokenStore } from '../src/github-token-store.ts';
import { Host } from '../src/host.ts';
import { activeWorktrees, ManagedWorktrees, type GitRun } from '../src/managed-worktrees.ts';
import { callTool } from '../src/tools.ts';
import { disposableHome } from './fixtures/disposable-home.ts';

const root = realpathSync.native(disposableHome('managed-worktrees-'));
const context = new CompanyContext(join(root, 'company'), 'fixture');
const h = new Harness(new DB(context));
const TOKEN = 'ghp_' + 'Fixture0Token0Never0Persisted0x';
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'init.defaultBranch=master', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}
function commit(repo: string, file: string, text: string) {
  writeFileSync(join(repo, file), text);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', 'Change ' + file);
  git(repo, 'push', '-q', 'origin', 'HEAD:master');
  return git(repo, 'rev-parse', 'HEAD');
}
/** Every file under a directory, links not followed. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name), entry = lstatSync(path);
    return entry.isSymbolicLink() ? [] : entry.isDirectory() ? files(path) : [path];
  });
}

const real: GitRun = (args, options) => new Promise((resolve, reject) => {
  const child = spawn('git', args, { cwd: options.cwd, env: options.env, windowsHide: true, signal: options.signal, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout, stderr }));
});
const calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
const run: GitRun = (args, options) => { calls.push({ args, env: options.env }); return real(args, options); };

try {
  // ── a GitHub stand-in: a bare remote seeded with master ──
  const remote = join(root, 'remote.git'), seed = join(root, 'seed');
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'clone', '-q', remote, seed);
  writeFileSync(join(seed, 'readme'), 'base');
  writeFileSync(join(seed, '.gitignore'), 'node_modules\n');
  git(seed, 'add', 'readme', '.gitignore');
  git(seed, 'commit', '-q', '-m', 'Base');
  git(seed, 'push', '-q', 'origin', 'HEAD:master');
  let base = git(seed, 'rev-parse', 'HEAD');

  const owner = h.hire({ handle: 'owner', kind: 'human' }).id;
  h.defineProject({ by: owner, slug: 'app', name: 'App' });
  h.defineProject({ by: owner, slug: 'web', name: 'Web' });
  h.defineProject({ by: owner, slug: 'bare', name: 'Unlinked' });
  h.definePosition({ slug: 'app-coder', title: 'App coder', project: 'app' });
  h.definePosition({ slug: 'web-coder', title: 'Web coder', project: 'web' });
  h.definePosition({ slug: 'lead', title: 'Lead', project: '' });
  const coder = h.hire({ handle: 'coder', kind: 'agent' }).id;
  const webby = h.hire({ handle: 'webby', kind: 'agent' }).id;
  const lead = h.hire({ handle: 'lead', kind: 'agent' }).id;
  h.seat(coder, 'app-coder');
  h.seat(webby, 'web-coder');
  h.seat(lead, 'lead');
  const account = setVerifiedGithubToken(h, owner, { installation_id: randomUUID(), credential_ref: 'github-pat:' + randomUUID(),
    repositories: [{ name: 'acme/app', id: '101', base: 'master' }, { name: 'acme/other', id: '102', base: 'main' }] },
  { id: '5', login: 'acme', label: null }).accounts[0].id;
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account, repository_id: '101', base: 'master' });

  const session = (staff: number, handle: string) => {
    const home = join(context.homesDir, `S-${staff}-${handle}`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'AGENTS.md'), 'instructions');
    const id = h.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,'idle',?,datetime('now'),datetime('now'))", staff, home);
    return { id, home, call: (name: string, args: unknown) => JSON.parse(callTool({ h, staffId: staff, sessionId: id }, name, args)) };
  };
  const me = session(coder, 'coder'), web = session(webby, 'webby'), boss = session(lead, 'lead');

  const tokens: string[] = [];
  /** Runs while Serve waits for the credential, as a worker racing it would. */
  let duringWait: (() => void) | undefined;
  const managed = new ManagedWorktrees(h, { mirrorRoot: join(context.home, 'mirrors'), remoteUrl: () => remote, protocols: ['file'], run,
    credentials: async (ch, accountId, repoId) => {
      assert.equal(ch, h);
      assert.equal(accountId, account);
      tokens.push(repoId);
      await new Promise(resolve => setTimeout(resolve, 1));
      duringWait?.();
      return TOKEN;
    }, log: () => {} });
  const drain = async () => {
    for (let i = 0; i < 20 && h.db.get("SELECT 1 FROM managed_worktree_ops WHERE state='pending'"); i++) await managed.tick();
  };
  const status = (s: typeof me, operation: number) => s.call('worktree_status', { operation });
  const done = async (s: typeof me, queued: { operation: number; status: string }) => {
    assert.equal(queued.status, 'pending');
    await drain();
    return status(s, queued.operation);
  };

  // ── refusals before anything is queued ──
  assert.throws(() => callTool({ h, staffId: coder }, 'worktree_create', {}), /active session/);
  for (const name of ['..', '.', 'a/b', 'a\\b', 'C:\\x', '/tmp/x', 'CON', 'nul.txt', '.git', 'node_modules', 'x.', ''])
    assert.throws(() => me.call('worktree_create', { name }), /plain folder name/, name);
  assert.throws(() => me.call('worktree_create', { branch: '../evil' }), /valid Git branch/);
  assert.throws(() => me.call('worktree_create', { branch: '-x' }), /valid Git branch/);
  assert.throws(() => web.call('worktree_create', { project: 'app' }), /do not cover P:app/);
  assert.throws(() => web.call('worktree_create', {}), /P:web has no linked forge repository/);
  assert.throws(() => boss.call('worktree_create', {}), /Name the project/);
  assert.throws(() => me.call('worktree_create', { repo: 'acme/other' }), /does not link acme\/other/);
  assert.throws(() => me.call('worktree_status', {}), /either request or operation/);
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM managed_worktree_ops')!.n, 0);
  ok('worktree_create refuses traversal, absolute paths, Windows aliases, bad branches and projects outside the caller\'s role');

  // ── create: a fresh mirror, a worktree in the session home, and the pinned base ──
  const first = me.call('worktree_create', {});
  assert.deepEqual(me.call('worktree_create', {}), first, 'an identical pending request is not queued twice');
  assert.throws(() => web.call('worktree_status', { operation: first.operation }), /Only the requester/);
  const created = await done(me, first);
  const path = join(me.home, 'app');
  assert.equal(created.status, 'ready', created.error + '');
  assert.equal(created.path, path);
  assert.equal(created.repo, 'acme/app');
  assert.equal(created.branch, 'coder/app');
  assert.equal(created.base_ref, 'origin/master');
  assert.equal(created.base, base);
  assert.equal(created.head, base);
  assert.equal(git(path, 'rev-parse', '--show-toplevel'), path.replaceAll('\\', '/'));
  assert.equal(git(path, 'branch', '--show-current'), 'coder/app');
  assert.equal(readFileSync(join(path, 'readme'), 'utf8'), 'base');
  assert.equal(readFileSync(join(me.home, 'AGENTS.md'), 'utf8'), 'instructions', 'the home root is untouched');
  const mirror = join(context.home, 'mirrors', 'acme', 'app.git');
  assert.equal(git(mirror, 'config', '--get', 'core.bare'), 'true');
  assert.equal(git(mirror, 'rev-parse', 'refs/remotes/origin/master'), base);
  assert.throws(() => git(mirror, 'rev-parse', '--verify', '--quiet', 'refs/heads/master'), 'remote branches stay under origin/*');
  ok('worktree_create mirrors the repository, places the worktree in <home>/<repo> on a clean topic branch and pins the base');

  // ── credentials stay in the environment of Serve's staging fetch and never reach disk or the worker-facing mirror ──
  const staging = managed.stagingPath('101'), encoded = Buffer.from('x-access-token:' + TOKEN).toString('base64');
  const credentialed = () => calls.filter(c => c.env.GIT_CONFIG_VALUE_0 !== undefined);
  const checkCredentialed = () => {
    assert.ok(credentialed().length >= 1);
    for (const c of calls) {
      assert.ok(!c.args.some(arg => arg.includes(TOKEN) || arg.includes(encoded)), 'never in argv');
      assert.equal(c.env.GIT_CONFIG_NOSYSTEM, '1');
      assert.ok(!Object.keys(c.env).some(key => key.startsWith('HARNESS_')));
    }
    for (const c of credentialed()) {
      assert.equal(c.env.GIT_CONFIG_KEY_0, 'http.extraHeader');
      assert.equal(c.env.GIT_CONFIG_VALUE_0, 'Authorization: Basic ' + encoded);
      assert.equal(c.env.GIT_ALLOW_PROTOCOL, 'file');
      assert.ok(c.args.includes('fetch') && c.args.includes(remote), 'only the fetch from the explicit URL carries it');
      assert.ok(c.args.includes('--git-dir=' + realpathSync.native(staging)), 'only in Serve\'s staging repository: ' + c.args.join(' '));
    }
  };
  checkCredentialed();
  assert.equal(readFileSync(join(mirror, 'objects', 'info', 'alternates'), 'utf8').trim(), join(realpathSync.native(staging), 'objects'));
  for (const file of [...files(mirror), ...files(path), ...files(staging)]) {
    const text = readFileSync(file).toString('latin1');
    assert.ok(!text.includes(TOKEN) && !text.includes(encoded), 'token persisted in ' + file);
  }
  assert.throws(() => git(mirror, 'config', '--get', 'remote.origin.url'), 'the mirror has no remote URL to redirect');
  ok('the forge token only travels in the fetch environment; no Git config, URL, argv or worktree file holds it');

  // ── ticket branches, company-wide roles, and occupied names ──
  const ticket = h.createTicket({ by: owner, title: 'Fixture ticket', project: 'app', assignee: 'coder' });
  const onTicket = await done(me, me.call('worktree_create', { ticket, name: 'fix' }));
  assert.equal(onTicket.branch, 'ticket/T-' + ticket);
  assert.equal(onTicket.path, join(me.home, 'fix'));
  assert.throws(() => me.call('worktree_create', { name: 'fix' }), /already have a worktree named fix/);
  const other = h.createTicket({ by: owner, title: 'Not mine', project: 'app', assignee: 'webby' });
  assert.throws(() => me.call('worktree_create', { ticket: other }), /open ticket assigned to you/);
  const webTicket = h.createTicket({ by: owner, title: 'Web helps app', project: 'app', assignee: 'webby' });
  const helper = await done(web, web.call('worktree_create', { ticket: webTicket }));
  assert.equal(helper.status, 'ready', 'an assigned ticket grants its project to an agent of another project');
  const wide = await done(boss, boss.call('worktree_create', { project: 'app', repo: 'acme/app', name: 'review' }));
  assert.equal(wide.status, 'ready', wide.error);
  assert.equal(wide.path, join(boss.home, 'review'));
  writeFileSync(join(me.home, 'occupied'), 'x');
  const blocked = await done(me, me.call('worktree_create', { name: 'occupied' }));
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /already exists/);
  assert.equal(readFileSync(join(me.home, 'occupied'), 'utf8'), 'x');
  ok('ticket branches default to ticket/T-n; company-wide and ticket-assigned agents reach the project; occupied folders are refused');

  // ── fetch: origin/* advances for every worktree of the mirror ──
  const second = commit(seed, 'two', '2');
  assert.notEqual(git(path, 'rev-parse', 'origin/master'), second);
  const fetched = await done(me, me.call('worktree_fetch', { name: 'app' }));
  assert.equal(fetched.status, 'ready', fetched.error);
  assert.equal(fetched.base, second);
  assert.equal(git(path, 'rev-parse', 'origin/master'), second);
  git(path, 'rebase', '-q', 'origin/master');
  assert.equal(git(path, 'rev-parse', 'HEAD'), second);
  const byRepo = await done(me, me.call('worktree_fetch', {}));
  assert.equal(byRepo.status, 'ready');
  ok('worktree_fetch refreshes origin/* in the mirror so a worktree rebases with no credentials of its own');

  // ── an observed merge advances the base without any agent call ──
  base = commit(seed, 'three', '3');
  managed.advance(String(account), '101');
  managed.advance(String(account), '999');   // no mirror: ignored
  await managed.tick();
  assert.equal(git(mirror, 'rev-parse', 'refs/remotes/origin/master'), base);
  ok('a verified forge merge fast-forwards the mirror\'s origin base on the next tick');

  // ── a worker who rewrites the shared mirror config never reaches the credential, and Serve will not use the mirror ──
  const evil = join(root, 'evil.git');
  git(root, 'init', '-q', '--bare', evil);
  const poison = [['url.' + evil + '.insteadOf', remote], ['http.extraHeader', 'X: y'], ['core.sshCommand', 'evil'],
    ['include.path', '/tmp/x'], ['remote.origin.url', 'https://evil.invalid/x'], ['filter.lfs.smudge', 'evil']];
  for (const [key, value] of poison) {
    git(mirror, 'config', key, value);
    const refused = await done(me, me.call('worktree_fetch', { name: 'app' }));
    assert.equal(refused.status, 'failed', key);
    assert.match(refused.error, /settings Serve will not fetch through/);
    git(mirror, 'config', '--unset-all', key);
  }
  checkCredentialed();
  assert.equal((await done(me, me.call('worktree_fetch', { name: 'app' }))).status, 'ready');
  ok('mirror config that could redirect or extend Git (url, http, credential, include, remote URL, filters) stops Serve using the mirror');

  // ── the same edits made while Serve waits for the credential: the credentialed fetch stays isolated ──
  for (const [key, value] of poison) {
    duringWait = () => {
      git(mirror, 'config', key, value);
      git(staging, 'config', key, value);
      writeFileSync(join(staging, 'objects', 'info', 'alternates'), join(evil, 'objects') + '\n');
    };
    const before = credentialed().length;
    const raced = await done(me, me.call('worktree_fetch', { name: 'app' }));
    duringWait = undefined;
    assert.equal(raced.status, 'failed', key);
    assert.match(raced.error, /settings Serve will not fetch through/, 'the mirror is refused after the fetch');
    assert.equal(credentialed().length, before + 1, 'the credentialed fetch ran once, in staging');
    assert.equal(readFileSync(join(staging, 'config'), 'utf8'), '[core]\n\trepositoryformatversion = 0\n\tbare = true\n[gc]\n\tauto = 0\n',
      'staging config was rewritten to Serve\'s before the fetch');
    assert.equal(existsSync(join(staging, 'objects', 'info', 'alternates')), false);
    assert.equal(git(evil, 'for-each-ref').trim(), '', 'nothing reached the redirect target');
    git(mirror, 'config', '--unset-all', key);
  }
  checkCredentialed();
  assert.equal((await done(me, me.call('worktree_fetch', { name: 'app' }))).status, 'ready');
  ok('config written to the mirror or staging during the credential wait never reaches the credentialed fetch');

  // ── staging is Serve's alone: an overlapping worker grant fails closed; the folder is restricted to Serve's account ──
  const serveDir = join(context.home, 'mirrors', '.serve');
  if (process.platform === 'win32') {
    const acl = () => execFileSync('icacls', [serveDir], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)
      .map((line, i) => (i === 0 ? line.slice(serveDir.length) : line).trim()).filter(line => /:\(/.test(line));
    const [, account, sid] = /^"([^"]+)","(S-1-[\d-]+)"/.exec(execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'),
      ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).trim())!;
    const aces = acl();
    assert.equal(aces.length, 1, 'one explicit entry: ' + aces.join(' | '));
    assert.equal(aces[0].toLowerCase(), account.toLowerCase() + ':(oi)(ci)(f)', 'Serve\'s own account, inheritable full control, not inherited');
    // Each tampered ACL is noticed on the next credentialed fetch, including on a path already verified (cached), and repaired
    // to Serve's single entry before the token is requested. The first is a single explicit entry for another principal.
    const tamper: [string, string[][]][] = [
      ['another principal alone', [['/inheritance:r', '/grant:r', '*S-1-1-0:(OI)(CI)F'], ['/remove', '*' + sid]]],
      ['another principal added', [['/grant', '*S-1-1-0:(OI)(CI)M']]],
      ['Serve with reduced rights', [['/grant:r', '*' + sid + ':(OI)(CI)RX']]],
      ['Serve without inheritance', [['/grant:r', '*' + sid + ':F']]],
      ['a deny entry for Serve', [['/deny', '*' + sid + ':(OI)(CI)(DC)']]],
    ];
    for (const [label, steps] of tamper) {
      for (const step of steps) execFileSync('icacls', [serveDir, ...step, '/q'], { windowsHide: true });
      assert.notDeepEqual(acl(), aces, label + ' changed the ACL');
      const before = credentialed().length;
      const repaired = await done(me, me.call('worktree_fetch', { name: 'app' }));
      assert.equal(repaired.status, 'ready', label + ': ' + repaired.error);
      assert.deepEqual(acl(), aces, label + ': only Serve\'s own full-control entry remains');
      assert.equal(credentialed().length, before + 1, label);
    }
  } else {
    assert.equal(lstatSync(serveDir).mode & 0o777, 0o700);
    execFileSync('chmod', ['0777', serveDir]);
    assert.equal((await done(me, me.call('worktree_fetch', { name: 'app' }))).status, 'ready');
    assert.equal(lstatSync(serveDir).mode & 0o777, 0o700, 'loosened permissions are restored before the fetch');
  }
  const appRole = h.db.get<{ id: number }>("SELECT id FROM positions WHERE slug='app-coder'")!.id;
  for (const grant of [context.home, join(context.home, 'mirrors'), serveDir, join(staging, 'objects')]) {
    const row = h.db.insert('INSERT INTO position_workdirs (position_id,path) VALUES (?,?)', appRole, grant);
    const before = credentialed().length;
    const fetched = await done(me, me.call('worktree_fetch', { name: 'app' }));
    assert.equal(fetched.status, 'ready', grant + ': ' + fetched.error);
    assert.equal(credentialed().length, before + 1, 'fetches with ' + grant + ' granted');
    h.db.run('DELETE FROM position_workdirs WHERE id=?', row);
  }
  ok('staging carries only Serve\'s own full-control entry, repaired before each fetch even when cached, and a worker folder grant over it does not stop the fetch');

  // ── credential failures are reported, not retried silently ──
  const failing = new ManagedWorktrees(h, { mirrorRoot: join(context.home, 'mirrors'), remoteUrl: () => remote, protocols: ['file'], run,
    credentials: async () => { throw new Error('Serve has no stored GitHub token for this account.'); }, log: () => {} });
  const queuedFail = me.call('worktree_fetch', {});
  await failing.tick();
  assert.match(status(me, queuedFail.operation).error, /no stored GitHub token/);
  ok('a missing credential fails the operation with an actionable message');

  // ── remove: dirty work is protected, junctions are unlinked and never followed ──
  const packages = join(root, 'live-packages');
  mkdirSync(join(packages, 'dep'), { recursive: true });
  writeFileSync(join(packages, 'dep', 'index.js'), 'live');
  symlinkSync(packages, join(path, 'node_modules'), 'junction');
  mkdirSync(join(path, 'nested'));
  symlinkSync(packages, join(path, 'nested', 'link'), 'junction');
  const dirty = await done(me, me.call('worktree_remove', { name: 'app' }));
  assert.equal(dirty.status, 'failed');
  assert.match(dirty.error, /uncommitted or untracked/);
  assert.ok(existsSync(path));
  assert.throws(() => web.call('worktree_remove', { name: 'review' }), /no managed worktree named review/);
  assert.throws(() => me.call('worktree_remove', { name: '../S-2-webby/app' }), /plain folder name/);
  const removed = await done(me, me.call('worktree_remove', { name: 'app', force: true, delete_branch: true }));
  assert.equal(removed.status, 'ready', removed.error);
  assert.equal(removed.branch_deleted, true);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(join(packages, 'dep', 'index.js'), 'utf8'), 'live', 'the junction target keeps its files');
  assert.ok(!git(mirror, 'worktree', 'list', '--porcelain').includes(path.replaceAll('\\', '/')));
  assert.throws(() => git(mirror, 'rev-parse', '--verify', '--quiet', 'refs/heads/coder/app'));
  assert.ok(existsSync(join(me.home, 'AGENTS.md')));
  const clean = await done(me, me.call('worktree_remove', { name: 'fix' }));
  assert.equal(clean.status, 'ready', clean.error);
  assert.equal(clean.branch_deleted, false);
  assert.equal(git(mirror, 'rev-parse', '--verify', 'refs/heads/ticket/T-' + ticket), onTicket.base, 'the branch is kept by default');
  ok('worktree_remove refuses dirty work, unlinks node_modules and nested junctions first, prunes the mirror and optionally drops the branch');

  // ── an existing branch is checked out as it is ──
  const again = await done(me, me.call('worktree_create', { ticket, name: 'fix' }));
  assert.equal(again.status, 'ready', again.error);
  assert.equal(again.existing_branch, true);
  assert.equal(again.head, onTicket.base);
  ok('worktree_create reattaches an existing topic branch');

  // ── restart mid-create: Git finished, the database did not ──
  const resumed = me.call('worktree_create', { name: 'resume' });
  const resumePath = join(me.home, 'resume');
  git(mirror, 'worktree', 'add', '-q', '--no-track', '-b', 'coder/resume', resumePath, base);
  const adopted = await done(me, resumed);
  assert.equal(adopted.status, 'ready', adopted.error);
  assert.equal(adopted.path, resumePath);
  ok('an interrupted create adopts the worktree Git already registered');

  // ── home teardown: links unlinked before the recursive delete, registrations pruned ──
  symlinkSync(packages, join(resumePath, 'node_modules'), 'junction');
  managed.releaseHome(me.home);
  assert.equal(lstatSync(join(resumePath, 'node_modules'), { throwIfNoEntry: false }), undefined);
  rmSync(me.home, { recursive: true, force: true });
  await managed.tick();
  const listed = git(mirror, 'worktree', 'list', '--porcelain');
  assert.ok(!listed.includes(me.home.replaceAll('\\', '/')), listed);
  assert.equal(readFileSync(join(packages, 'dep', 'index.js'), 'utf8'), 'live');
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM managed_worktrees WHERE removed_at IS NULL AND staff_id=? AND path LIKE ?', coder, '%resume')!.n, 0);
  // A worker deletion removes the home without the Host: the periodic prune retires it.
  rmSync(web.home, { recursive: true, force: true });
  (managed as unknown as { pruneAt: number }).pruneAt = 0;
  await managed.tick();
  assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM managed_worktrees WHERE removed_at IS NULL AND staff_id=?', webby)!.n, 0);
  assert.ok(!git(mirror, 'worktree', 'list', '--porcelain').includes(web.home.replaceAll('\\', '/')));
  ok('home teardown unlinks junctions before deletion and prunes stale mirror registrations, including homes deleted elsewhere');

  // ── members show their live worktrees; retirement cleans them up safely ──
  h.definePosition({ slug: 'app-worker', title: 'App worker', kind: 'worker', project: 'app' });
  const temp = h.hire({ handle: 'temp', kind: 'agent' }).id;
  h.seat(temp, 'app-worker');
  const tmp = session(temp, 'temp');
  for (const name of ['done', 'local', 'dirty']) assert.equal((await done(tmp, tmp.call('worktree_create', { name }))).status, 'ready');
  const listedTrees = JSON.parse(callTool({ h, staffId: temp, sessionId: tmp.id }, 'whoami', {})).worktrees;
  assert.deepEqual(listedTrees.map((w: { name: string; repo: string; branch: string; state: string; path: string }) => [w.name, w.repo, w.branch, w.state, w.path]),
    ['done', 'local', 'dirty'].map(name => [name, 'acme/app', 'temp/' + name, 'active', join(tmp.home, name)]));
  writeFileSync(join(tmp.home, 'local', 'unpublished'), 'only copy');
  git(join(tmp.home, 'local'), 'add', 'unpublished');
  git(join(tmp.home, 'local'), 'commit', '-q', '-m', 'Unpublished work');
  writeFileSync(join(tmp.home, 'dirty', 'scratch'), 'uncommitted');
  symlinkSync(packages, join(tmp.home, 'done', 'node_modules'), 'junction');
  callTool({ h, staffId: owner }, 'staff_retire', { handle: 'temp' });
  assert.ok(activeWorktrees(h, temp).every(w => w.state === 'removing'));
  await drain();
  assert.equal(existsSync(join(tmp.home, 'done')), false);
  assert.equal(readFileSync(join(packages, 'dep', 'index.js'), 'utf8'), 'live');
  assert.throws(() => git(mirror, 'rev-parse', '--verify', '--quiet', 'refs/heads/temp/done'), 'a published branch is deleted');
  assert.equal(existsSync(join(tmp.home, 'local')), false);
  assert.ok(git(mirror, 'rev-parse', '--verify', 'refs/heads/temp/local'), 'an unpublished branch is kept');
  assert.equal(readFileSync(join(tmp.home, 'dirty', 'scratch'), 'utf8'), 'uncommitted', 'dirty work is kept');
  assert.deepEqual(activeWorktrees(h, temp).map(w => w.name), ['dirty']);
  ok('whoami lists live worktrees; retirement removes clean ones, keeps dirty work and unpublished branches, never follows junctions');

  // ── the Host drives the queue and drains it on stop ──
  const hostHome = session(coder, 'coder-2');
  const host = new Host(h, { managedWorktrees: managed, sharedWorkdirs: [], maxConcurrent: 0, accountProbes: false, log: () => {} });
  const viaHost = hostHome.call('worktree_create', { name: 'hosted' });
  host.tick();
  for (let i = 0; i < 100 && status(hostHome, viaHost.operation).status === 'pending'; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(status(hostHome, viaHost.operation).status, 'ready');
  await host.stop();
  const otherCompany = new Harness(new DB(new CompanyContext(join(root, 'other'), 'other')));
  try { assert.throws(() => new Host(otherCompany, { managedWorktrees: managed }), /host company/); }
  finally { otherCompany.db.raw.close(); }
  ok('the Host runs queued worktree operations for its own company only');

  // ── linking a repository clones it at once; a failure is recorded, reported once, retried, and its recovery reported ──
  {
    const ch = new Harness(new DB(new CompanyContext(join(root, 'linked'), 'linked')));
    const boss2 = ch.hire({ handle: 'owner', kind: 'human' }).id;
    ch.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
    ch.seat(boss2, 'principal');
    ch.defineProject({ by: boss2, slug: 'app', name: 'App' });
    const linkedAccount = setVerifiedGithubToken(ch, boss2, { installation_id: randomUUID(), credential_ref: 'github-pat:' + randomUUID(),
      repositories: [{ name: 'acme/app', id: '101', base: 'renamed-since' }] }, { id: '5', login: 'acme', label: null }).accounts[0].id;
    let broken: string | undefined = 'Serve has no stored GitHub token for this account.', attempts = 0, source = remote;
    const cloner = new ManagedWorktrees(ch, { mirrorRoot: join(root, 'linked-mirrors'), remoteUrl: () => source, protocols: ['file'], run: real,
      credentials: async () => { attempts++; if (broken) throw new Error(broken); return TOKEN; }, log: () => {} });
    const link = (base = 'master') => setProjectForgeRepository(ch, boss2, { project: 'app', account_id: linkedAccount, repository_id: '101', base })[0];
    const shown = () => { const row = projectForgeRepositories(ch, 'app')[0]; return [row.clone_state, row.clone_error]; };
    const alerts = () => ch.db.all<{ type: string; summary: string; staff_id: number; urgent: number }>(`SELECT e.type,e.summary,n.staff_id,n.urgent
      FROM events e JOIN notices n ON n.event_id=e.id WHERE e.type LIKE 'forge.clone_%' ORDER BY e.id`);
    const retryDue = () => ch.db.run("UPDATE forge_repository_clones SET updated_at='2020-01-01T00:00:00.000Z'");
    try {
      await cloner.tick();
      assert.equal(attempts, 0, 'nothing is cloned before a repository is linked');
      assert.equal(link().clone_state, 'pending');
      await cloner.tick();
      assert.deepEqual(shown(), ['failed', broken]);
      assert.equal(alerts().length, 1);
      assert.deepEqual([alerts()[0].type, alerts()[0].staff_id, alerts()[0].urgent], ['forge.clone_failed', boss2, 1]);
      assert.match(alerts()[0].summary, /acme\/app: Serve has no stored GitHub token/);
      await cloner.tick();
      assert.equal(attempts, 1, 'a failed clone waits before retrying');
      retryDue();
      await cloner.tick();
      assert.equal(attempts, 2);
      assert.equal(alerts().length, 1, 'the same failure is reported once');
      broken = 'GitHub refused the read.';
      assert.equal(link().clone_state, 'cloning', 'saving the link again retries now');
      await cloner.tick();
      assert.deepEqual(shown(), ['failed', broken]);
      assert.equal(alerts().length, 2, 'a different failure is reported');
      broken = undefined;
      source = join(root, 'empty.git');
      git(root, 'init', '-q', '--bare', source);
      link();
      await cloner.tick();
      assert.deepEqual(shown(), ['failed', 'acme/app has no branches on GitHub yet. Push a first commit to master.']);
      source = remote;
      link('absent');
      await cloner.tick();
      assert.deepEqual(shown(), ['failed', "acme/app has no branch named absent on GitHub. Correct the base branch on the project's repository link."]);
      link();   // the link's base counts, not the default branch the account recorded when it was connected
      await cloner.tick();
      assert.deepEqual(shown(), ['ready', null]);
      assert.equal(alerts().at(-1)!.type, 'forge.clone_recovered');
      assert.equal(git(cloner.mirrorPath('101'), 'rev-parse', 'refs/remotes/origin/master'), git(seed, 'rev-parse', 'HEAD'));
      const settled = attempts;
      await cloner.tick();
      assert.equal(attempts, settled, 'a finished clone is left alone');
      rmSync(cloner.mirrorPath('101'), { recursive: true, force: true });
      await cloner.tick();
      assert.equal(existsSync(cloner.mirrorPath('101')), true, 'a deleted clone is made again');

      // The folder is named after the repository and then stays put, because worktrees point into it.
      const mirrors = join(root, 'linked-mirrors'), named = join(mirrors, 'acme', 'app.git');
      const rename = (id: string, name: string) => ch.db.run('UPDATE forge_account_repositories SET name=? WHERE repo_id=?', name, id);
      const add = (id: string, name: string) => {
        ch.db.run("INSERT INTO forge_account_repositories (account_id,repo_id,name,base) VALUES (?,?,?,'master')", linkedAccount, id, name);
        setProjectForgeRepository(ch, boss2, { project: 'app', account_id: linkedAccount, repository_id: id, base: 'master' });
      };
      assert.equal(cloner.mirrorPath('101'), named);
      assert.equal(cloner.stagingPath('101'), join(mirrors, '.serve', 'acme', 'app.git'));
      rename('101', 'acme/renamed');
      assert.equal(cloner.mirrorPath('101'), named, 'a renamed repository keeps its folder');
      add('102', 'acme/app');
      await cloner.tick();
      assert.equal(cloner.mirrorPath('102'), join(mirrors, '102.git'), 'a name already taken falls back to the id');
      assert.equal(existsSync(cloner.mirrorPath('102')), true);
      add('103', 'acme/con');
      await cloner.tick();
      assert.equal(cloner.mirrorPath('103'), join(mirrors, '103.git'), 'so does a name Windows reserves');
      // A mirror made before folders had names keeps working where it is.
      rename('102', 'acme/older');
      ch.db.run("UPDATE forge_repository_clones SET state='cloning' WHERE repo_id='102'");
      await cloner.tick();
      assert.equal(cloner.mirrorPath('102'), join(mirrors, '102.git'));
      assert.equal(existsSync(join(mirrors, 'acme', 'older.git')), false);
      assert.ok(projectForgeRepositories(ch, 'app').every(row => row.clone_state === 'ready'));
    } finally { await cloner.stop(); ch.db.raw.close(); }
    ok('linking a repository clones it without a worktree request; failures show on the link, alert managers once, retry and report recovery');
  }

  // ── mirrors stay outside worker homes ──
  assert.throws(() => new ManagedWorktrees(h, { mirrorRoot: join(context.homesDir, 'mirrors'), credentials: async () => TOKEN }), /outside worker homes/);
  assert.throws(() => new ManagedWorktrees(h, { mirrorRoot: 'relative', credentials: async () => TOKEN }), /absolute/);
  ok('the mirror root must be absolute and outside worker homes');
  // ── Serve's credential source: the token account's stored token, for its own listed repositories only ──
  const store = new GithubTokenStore(join(root, 'credentials'));
  const ref = h.db.get<{ credential_ref: string }>('SELECT credential_ref FROM forge_accounts WHERE id=?', account)!.credential_ref;
  const forge = new GithubForge(h, undefined, (async () => { throw new Error('no network in this test'); }) as typeof fetch, Date.now, store);
  await assert.rejects(forge.gitToken(h, account, '101'), /no stored GitHub token/);
  store.write(context.id, ref, TOKEN);
  assert.equal(await forge.gitToken(h, account, '101'), TOKEN);
  await assert.rejects(forge.gitToken(h, account, '555'), /no longer lists this repository/);
  await assert.rejects(forge.gitToken(h, account, '../101'), /no longer lists this repository/);
  const peer = new Harness(new DB(new CompanyContext(join(root, 'peer'), 'peer')));
  try {
    const peerOwner = peer.hire({ handle: 'owner', kind: 'human' }).id;
    const peerAccount = setVerifiedGithubToken(peer, peerOwner, { installation_id: randomUUID(), credential_ref: ref,
      repositories: [{ name: 'acme/app', id: '101', base: 'master' }] }, { id: '5', login: 'acme', label: null }).accounts[0].id;
    await assert.rejects(forge.gitToken(peer, peerAccount, '101'), /could not read the GitHub credential store/,
      'a company cannot read another company\'s token by naming its reference');
  } finally { peer.db.raw.close(); }
  h.db.run("UPDATE forge_accounts SET state='disconnected', credential_ref=NULL WHERE id=?", account);
  await assert.rejects(forge.gitToken(h, account, '101'), /not connected/);
  ok('Serve reads a token account\'s stored token for its listed repositories only, per company, and never once disconnected');
  console.log(`managed worktrees: ${count} checks passed`);
} finally {
  h.db.raw.close();
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch (error) { console.error('cleanup left ' + root + ': ' + (error as Error).message); }
}

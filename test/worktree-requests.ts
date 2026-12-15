import './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { Host } from '../src/host.ts';
import { callTool } from '../src/tools.ts';
import { secondaryAllows } from '../src/web-companies.ts';
import { WorktreeQueue } from '../src/worktree-requests.ts';
import { disposableHome } from './fixtures/disposable-home.ts';

const root = realpathSync.native(disposableHome('worktree-requests-'));
const context = new CompanyContext(join(root, 'company'), 'fixture');
const h = new Harness(new DB(context));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}

try {
  const seed = join(root, 'seed'), source = join(root, 'backing.git'), remote = join(root, 'remote.git');
  const grant = join(root, 'existing grant'), outside = join(root, 'outside');
  for (const path of [seed, grant, outside]) mkdirSync(path);
  git(seed, 'init', '-b', 'master');
  writeFileSync(join(seed, 'readme'), 'base');
  git(seed, 'add', 'readme');
  git(seed, 'commit', '-m', 'Base');
  const base = git(seed, 'rev-parse', 'HEAD');
  git(root, 'clone', '--bare', seed, source);
  git(root, 'init', '--bare', remote);
  const hook = join(source, 'hooks', 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\nprintf ran > unexpected-hook\n');
  chmodSync(hook, 0o755);

  const owner = h.hire({ handle: 'owner', kind: 'human' }).id;
  const worker = h.hire({ handle: 'coder', kind: 'agent' }).id;
  const stranger = h.hire({ handle: 'other', kind: 'agent' }).id;
  h.defineProject({ by: owner, slug: 'app', name: 'App' });
  const ticket = h.createTicket({ by: owner, title: 'Fixture ticket', project: 'app', assignee: 'coder', workdirs: [grant] });
  const home = join(context.homesDir, 'worker');
  mkdirSync(home, { recursive: true });
  const sessionId = h.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,'idle',?,datetime('now'),datetime('now'))", worker, home);
  const contextForWorker = { h, staffId: worker, sessionId };
  const call = (name: string, args: unknown) => JSON.parse(callTool(contextForWorker, name, args));
  const request = (path: string, forTicket = ticket) => call('worktree_request', { ticket: forTicket, path });
  const result = (id: number) => call('worktree_status', { request: id });
  const path = join(grant, 'named worktree');
  assert.throws(() => request(path), /no configured worktree repository/);
  assert.equal(existsSync(path), false);

  const queue = new WorktreeQueue(h, [context.home, seed], JSON.stringify([
    { company: context.id, project: 'app', repo: source, base: 'refs/heads/master', destinations: [grant] },
  ]));
  const host = new Host(h, { worktreeQueue: queue, sharedWorkdirs: [], maxConcurrent: 0, accountProbes: false, log: () => {} });
  host.tick();
  assert.equal(secondaryAllows('POST /api/tool/:name', 'worktree_request'), false);
  assert.throws(() => callTool({ h, staffId: stranger }, 'worktree_request', { ticket, path }), /active ticket assignee/);

  const first = request(path);
  assert.equal(first.status, 'pending');
  assert.deepEqual(request(path), first);
  assert.equal(existsSync(path), false, 'the tool does not run Git');
  host.tick();
  const branch = 'ticket/T-' + ticket;
  assert.deepEqual(result(first.request), { request: first.request, status: 'ready', path, branch,
    base_ref: 'refs/heads/master', base, reused: false });
  assert.equal(git(path, 'rev-parse', 'HEAD'), base);
  assert.equal(git(path, 'branch', '--show-current'), branch);
  assert.equal(existsSync(join(path, 'unexpected-hook')), false);
  assert.equal(existsSync(join(source, 'unexpected-hook')), false);
  assert.deepEqual(h.grantedDirs(worker), [grant]);

  writeFileSync(join(path, 'readme'), 'local edit');
  writeFileSync(join(path, 'untracked'), 'local untracked');
  git(seed, 'commit', '--allow-empty', '-m', 'Advance base');
  git(seed, 'push', source, 'master');
  const repeat = request(path);
  host.tick();
  assert.deepEqual(result(repeat.request), { ...result(first.request), request: repeat.request, reused: true });
  assert.equal(readFileSync(join(path, 'readme'), 'utf8'), 'local edit');
  assert.equal(readFileSync(join(path, 'untracked'), 'utf8'), 'local untracked');

  git(path, 'add', 'readme');
  git(path, 'commit', '-m', 'Worker change');
  const head = git(path, 'rev-parse', 'HEAD');
  git(path, 'push', remote, 'HEAD:refs/heads/' + branch);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/' + branch), head);
  console.log('Created and reused a linked worktree, then committed and verified a topic push to a disposable bare remote:', head);

  const linkedOutside = join(grant, 'junction');
  symlinkSync(outside, linkedOutside, process.platform === 'win32' ? 'junction' : 'dir');
  const extra = h.createTicket({ by: owner, title: 'Refusal fixture', project: 'app', assignee: 'coder' });
  const occupied = join(grant, 'occupied');
  mkdirSync(occupied);
  writeFileSync(join(occupied, 'keep'), 'original');
  for (const [destination, expected, forTicket] of [
    [join(outside, 'unauthorized'), /current write grant/, extra],
    [join(linkedOutside, 'escape'), /without symlinks or junctions/, extra],
    [occupied, /unrelated directory/, extra],
    [join(grant, 'branch conflict'), /already exists/, ticket],
  ] as const) {
    const refused = request(destination, forTicket).request;
    host.tick();
    const refusal = result(refused);
    assert.equal(refusal.status, 'failed');
    assert.match(refusal.error, expected);
    console.log('Refused:', refusal.error);
  }
  assert.equal(readFileSync(join(occupied, 'keep'), 'utf8'), 'original');
  assert.equal(existsSync(join(outside, 'escape')), false);

  h.updateTicket(extra, worker, { workdirs: [outside] });
  const selfDeclared = request(join(outside, 'self-declared grant'), extra).request;
  host.tick();
  assert.match(result(selfDeclared).error, /operator-configured worktree root/);
  assert.equal(existsSync(join(outside, 'self-declared grant')), false);
  h.updateTicket(extra, owner, { workdirs: [] });

  h.updateTicket(ticket, owner, { workdirs: [grant, source] });
  const writableConfig = request(join(grant, 'writable config'), extra).request;
  host.tick();
  assert.match(result(writableConfig).error, /configuration must be outside your write grants/);
  assert.equal(existsSync(join(grant, 'writable config')), false);

  h.updateTicket(ticket, owner, { workdirs: [grant, context.home, seed] });
  for (const protectedPath of [join(context.home, 'forbidden'), join(seed, 'forbidden')]) {
    const refused = request(protectedPath, extra).request;
    host.tick();
    assert.match(result(refused).error, /overlaps protected Serve data/);
    assert.equal(existsSync(protectedPath), false);
  }

  const revoked = request(join(grant, 'revoked'), extra).request;
  h.updateTicket(ticket, owner, { workdirs: [] });
  host.tick();
  assert.match(result(revoked).error, /current write grant/);
  assert.equal(existsSync(join(grant, 'revoked')), false);
} finally {
  h.db.raw.close();
  assert.equal(realpathSync.native(root), root);
  rmSync(root, { recursive: true, force: true });
}

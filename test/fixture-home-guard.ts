// T-229: a test fixture run directly from a worker shell inherited the live HARNESS_HOME and wrote fixture
// staff/accounts into the live company. Fixtures now mark themselves and company resolution refuses any home
// that does not really resolve inside the OS temp directory.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';

const { CompanyContext, FIXTURE_MARKER, canonicalHomeKey, insideTemp } = await import('../src/company.ts');
let checks = 0;
const ok = (text: string) => console.log(`ok ${++checks} - ${text}`);
const linkType = process.platform === 'win32' ? 'junction' : 'dir';
const refused = /refused company home/;
const cleanup: string[] = [];
// Links are removed, never followed (fs.rm uses lstat); runs even when an assertion fails.
process.on('exit', () => { for (const path of cleanup.reverse()) rmSync(path, { recursive: true, force: true }); });

const helper = await import('./fixtures/disposable-home.ts');
assert.equal(helper.FIXTURE_MARKER, FIXTURE_MARKER, 'helper and company resolution agree on the marker name');
delete process.env[FIXTURE_MARKER];

const realTemp = realpathSync.native(tmpdir());
const temp = mkdtempSync(join(tmpdir(), 'harness-fixture-guard-'));
cleanup.push(temp);
// A writable path outside temp that never exists, standing in for a live data/ home.
const repo = resolve(import.meta.dirname, '..');
const outside = join(repo, `fixture-guard-probe-${process.pid}`);
// Canonical, separator-aware classification (not a lexical prefix test).
const outsideIsTemp = insideTemp(outside);

assert.equal(new CompanyContext(outside).home, outside, 'unmarked processes (host, CLI) keep any home');
process.env[FIXTURE_MARKER] = '1';
try {
  assert.equal(new CompanyContext(temp).home, temp, 'marked processes accept a disposable temp home');
  assert.ok(new CompanyContext(join(temp, 'nested', 'missing-leaf')), 'missing descendants of a temp home are accepted');
  // Unconditional: these never resolve inside temp, wherever the repository lives.
  assert.throws(() => new CompanyContext(tmpdir()), refused, 'the temp root itself is not disposable');
  assert.throws(() => new CompanyContext(realTemp), refused, 'nor is its canonical form');
  assert.throws(() => new CompanyContext(`${realTemp}-sibling`), refused, 'prefix siblings of the temp root are outside');
  assert.throws(() => new CompanyContext(join(`${realTemp}-sibling`, 'missing-leaf')), refused);
  assert.throws(() => new CompanyContext(join(temp, '..', '..', `escape-${process.pid}`)), refused, 'dot segments cannot escape');
  if (!outsideIsTemp) assert.throws(() => new CompanyContext(outside), refused, 'a non-temp home (live data/ shape) is refused');
  ok('marker confines homes to the canonical temp directory; root, prefix siblings and dot escapes refused; unmarked unchanged');

  // A link inside temp whose target is outside temp: existing parent, missing leaf, and the link itself.
  const outsideTarget = mkdtempSync(join(outsideIsTemp ? realTemp : repo, `.fixture-guard-target-`));
  cleanup.push(outsideTarget);
  const targetIsOutside = !insideTemp(outsideTarget);
  const escape = join(temp, 'escape-link');
  symlinkSync(outsideTarget, escape, linkType);
  if (targetIsOutside) {
    assert.throws(() => new CompanyContext(escape), refused, 'existing link to outside');
    assert.throws(() => new CompanyContext(join(escape, 'new-home')), refused, 'missing leaf under link to outside');
    assert.throws(() => new CompanyContext(join(escape, 'a', 'b')), refused, 'missing subtree under link to outside');
    assert.equal(existsSync(join(outsideTarget, 'new-home')), false, 'nothing created beyond the link');
  } else console.log('# link-escape probes need a writable directory outside temp; repository is inside temp');
  // A dangling link: its target, not its name, would receive writes.
  const dangling = join(temp, 'dangling-link');
  symlinkSync(join(outsideIsTemp ? realTemp : repo, `fixture-guard-gone-${process.pid}`), dangling, linkType);
  assert.throws(() => new CompanyContext(join(dangling, 'new-home')), refused, 'dangling link fails closed');
  assert.throws(() => canonicalHomeKey(dangling), refused);
  // A link inside temp pointing elsewhere inside temp stays acceptable.
  const innerTarget = mkdtempSync(join(tmpdir(), 'harness-fixture-guard-inner-'));
  cleanup.push(innerTarget);
  symlinkSync(innerTarget, join(temp, 'inner-link'), linkType);
  assert.ok(new CompanyContext(join(temp, 'inner-link', 'missing-leaf')), 'link to inside temp with missing leaf accepted');
  ok(`links resolve through their targets: escape ${targetIsOutside ? 'refused' : 'skipped'}, dangling refused, inner accepted`);

  // tmpdir() as an alias (link) of its canonical path: missing descendants must still be accepted,
  // and the alias root itself still refused.
  const aliasBase = mkdtempSync(join(tmpdir(), 'harness-fixture-guard-real-'));
  cleanup.push(aliasBase);
  const aliasParent = outsideIsTemp ? temp : mkdtempSync(join(repo, '.fixture-guard-alias-'));
  if (!outsideIsTemp) cleanup.push(aliasParent);
  const alias = join(aliasParent, 'tmp-alias');
  symlinkSync(aliasBase, alias, linkType);
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = alias;
  try {
    assert.equal(tmpdir(), alias, 'tmpdir() now reports the alias');
    assert.ok(new CompanyContext(join(alias, 'new-home', 'missing-leaf')), 'missing descendant via aliased temp root accepted');
    assert.ok(new CompanyContext(join(aliasBase, 'new-home')), 'same location via canonical path accepted');
    assert.throws(() => new CompanyContext(alias), refused, 'aliased temp root itself refused');
    assert.throws(() => new CompanyContext(temp), refused, 'the previous temp directory is outside the aliased one');
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
  ok('aliased temp root: canonical containment accepts missing descendants and refuses the root');

  // A filesystem-root temp (TMPDIR=/ on POSIX, a drive root on Windows). Pure resolution: nothing is created.
  const fsRoot = parse(realTemp).root;
  const savedRoot = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = fsRoot;
  try {
    assert.equal(insideTemp(fsRoot), false, 'filesystem-root temp: the root itself is not inside');
    assert.throws(() => new CompanyContext(fsRoot), refused, 'filesystem-root temp: the root is refused');
    const strict = join(fsRoot, `fixture-guard-root-child-${process.pid}`, 'missing-leaf');
    assert.ok(new CompanyContext(strict), 'filesystem-root temp: strict descendants follow the policy');
    assert.equal(existsSync(join(fsRoot, `fixture-guard-root-child-${process.pid}`)), false, 'nothing created at the root');
  } finally {
    for (const [key, value] of Object.entries(savedRoot)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
  ok(`filesystem-root temp (${fsRoot}): root refused, strict descendants accepted`);
} finally {
  delete process.env[FIXTURE_MARKER];
}

if (!outsideIsTemp) {
  // The incident shape: shutdown-child with an inherited non-temp HARNESS_HOME, run directly (no IPC) and forked.
  const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_HOME: outside };
  delete env[FIXTURE_MARKER]; delete env.HARNESS_COMPANY; delete env.HARNESS_SESSION; delete env.HARNESS_TOKEN;
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'shutdown-child.ts'), 'claude'],
    { env, encoding: 'utf8', timeout: 30_000 });
  assert.notEqual(run.status, 0, 'direct run must fail');
  assert.match(run.stderr, /refused company home|must be forked/);
  assert.equal(existsSync(outside), false, 'nothing was created at the inherited home');
  // Even when forked with IPC (passing the fork check), the marker refuses the home before any Host or DB exists.
  const child = fork(join(import.meta.dirname, 'shutdown-child.ts'), ['claude'],
    { env, execArgv: ['--disable-warning=ExperimentalWarning'], silent: true });
  let stderr = '';
  child.stderr!.on('data', d => { stderr += d; });
  const [code] = await once(child, 'exit');
  assert.notEqual(code, 0);
  assert.match(stderr, refused);
  assert.equal(existsSync(outside), false, 'nothing was created at the inherited home');
  ok('shutdown-child with an inherited non-temp home exits before opening a company, direct or forked');
} else console.log('# skipped child probes: no writable path outside temp (repository is inside temp)');

console.log(`all ${checks} fixture home guard checks passed`);

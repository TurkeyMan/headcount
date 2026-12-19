// Claude project memory import: parsing, confinement to the account profile, idempotent writes, session-import
// integration and the browser-only HTTP gate.
import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import { fixtureSession, seedFixtureLogin } from './fixtures/auth-client.ts';

const root = disposableHome('harness-claude-memories-');
process.env.HARNESS_HOME = join(root, 'company');
process.env.CLAUDE_CONFIG_DIR = join(root, 'default-claude-profile');
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { CompanyContext } = await import('../src/company.ts');
const { SessionImports } = await import('../src/external-session-import.ts');
const { startWeb } = await import('../src/web.ts');
const { ServeAuth } = await import('../src/serve-auth.ts');
const { secondaryAllows } = await import('../src/web-companies.ts');
const mem = await import('../src/claude-memories.ts');

let passed = 0;
const check = async (name: string, fn: () => unknown) => { await fn(); console.log(`ok ${++passed} - ${name}`); };
const write = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };

const h = new Harness(new DB(new CompanyContext(process.env.HARNESS_HOME)));
try {
  const owner = h.hire({ handle: 'owner', kind: 'human' });
  h.defineProject({ slug: 'bc', name: 'Beautiful Code', by: owner.id });
  h.definePosition({ slug: 'pool', title: 'BC pool', kind: 'worker', project: 'bc' });
  h.definePosition({ slug: 'any', title: 'Any pool', kind: 'worker' });
  h.definePosition({ slug: 'agent-manager', title: 'Agent manager', can_manage: true });
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'agent-manager' });
  const profile = join(root, 'claude-profile'), other = join(root, 'other-profile');
  const repo = join(root, 'repo'), outside = join(root, 'outside');
  for (const dir of [profile, other, repo, outside]) mkdirSync(dir, { recursive: true });
  const cwd = realpathSync.native(repo);
  for (const [name, value] of [['claude', profile], ['claude-other', other]] as const) {
    const a = h.defineAccount({ name, provider: 'claude', kind: 'config_dir', value });
    h.setAccountUsage(a.id, { ok: true, checked_at: new Date().toISOString(), windows: [], default_model: 'claude-fixture',
      models: [{ id: 'claude-fixture', effort_levels: ['low', 'high'] }] });
  }
  h.defineAccount({ name: 'codex', provider: 'codex' });
  seedModelCatalog(h, 'claude', 'claude-fixture');

  const folder = mem.claudeProjectFolder(cwd);
  const memDir = join(profile, 'projects', folder, 'memory');
  write(join(memDir, 'MEMORY.md'), '# Index\n- [Deploy steps](deploy.md) — how to ship the site\n- [Plain](plain-note.md): a hook from the index\n');
  write(join(memDir, 'deploy.md'), '---\nname: deploy-steps\ndescription: Ship with the release script\nmetadata:\n  type: project\n---\n\nRun `npm run release`.\n');
  write(join(memDir, 'plain-note.md'), 'No frontmatter here.\r\nSecond line.\r\n');
  write(join(memDir, 'empty.md'), '---\nname: empty\n---\n\n');
  write(join(memDir, 'dupe.md'), '---\nname: deploy-steps\n---\nAnother body\n');
  write(join(memDir, 'huge.md'), 'x'.repeat(mem.MEMORY_LIMITS.fileBytes + 1));
  write(join(memDir, 'notes.txt'), 'not markdown');
  write(join(outside, 'secret.md'), 'outside secret');
  linkSync(join(outside, 'secret.md'), join(memDir, 'hardlink.md'));
  let fileLink = true;
  try { symlinkSync(join(outside, 'secret.md'), join(memDir, 'link.md'), 'file'); } catch { fileLink = false; }
  // A whole project folder that is a junction out of the profile must not be listed or read.
  write(join(outside, 'escaped', 'memory', 'leak.md'), 'outside memory');
  symlinkSync(join(outside, 'escaped'), join(profile, 'projects', 'escaped-project'), 'junction');
  write(join(other, 'projects', folder, 'memory', 'private.md'), '---\nname: other-account\n---\nOther account only\n');

  await check('frontmatter and MEMORY.md index parse', () => {
    const p = mem.parseFrontmatter('---\nname: "k"\nmetadata:\n  type: user\n---\nBody\n');
    assert.deepEqual(p.fields, { name: 'k', 'metadata.type': 'user' });
    assert.equal(p.body, 'Body\n');
    assert.deepEqual(mem.parseFrontmatter('Just text').fields, {});
    const idx = mem.parseMemoryIndex('- [A](a.md) — hook a\n* [B](./b.md)\n- [C](../c.md) — escape\n');
    assert.deepEqual([...idx], [['a.md', 'hook a'], ['b.md', 'B']]);
  });

  await check('reads topic files inside the profile and refuses links, oversize, empties and duplicates', () => {
    const { memories, skipped } = mem.readClaudeMemories(profile, folder);
    assert.deepEqual(memories.map(m => [m.key, m.summary, m.type]), [
      ['deploy-steps', 'Ship with the release script', 'project'],
      ['plain-note', 'a hook from the index', null],
    ]);
    assert.equal(memories[1].value, 'No frontmatter here.\nSecond line.');
    const reasons = Object.fromEntries(skipped.map(s => [s.file, s.reason]));
    assert.match(reasons['dupe.md'], /duplicate key/);
    assert.match(reasons['empty.md'], /empty/);
    assert.match(reasons['huge.md'], /larger than/);
    assert.match(reasons['hardlink.md'], /hard-linked/);
    if (fileLink) assert.match(reasons['link.md'], /not a regular file/);
    assert.ok(!memories.some(m => /secret/.test(m.value)));
    assert.ok(!('MEMORY.md' in reasons) && !('notes.txt' in reasons));
  });

  await check('folder names are confined and junctioned folders are invisible', () => {
    assert.throws(() => mem.readClaudeMemories(profile, '..'), /Choose a Claude project folder/);
    assert.throws(() => mem.readClaudeMemories(profile, '../outside'), /Choose a Claude project folder/);
    assert.throws(() => mem.readClaudeMemories(profile, 'escaped-project'), /no readable memory folder/);
    assert.deepEqual(mem.claudeMemoryFolders(profile).map(f => f.folder), [folder]);
    assert.equal(mem.claudeFolderFor(profile, cwd), folder);
    assert.equal(mem.claudeFolderFor(profile, join(cwd, 'missing')), undefined);
    const redirected = join(root, 'redirected-profile');
    mkdirSync(redirected);
    symlinkSync(join(profile, 'projects'), join(redirected, 'projects'), 'junction');
    assert.throws(() => mem.readClaudeMemories(redirected, folder), /redirected/);
  });

  const imports = new SessionImports([h], async () => [], join(root, 'checkout'));
  await check('only human managers on runnable Claude accounts can preview or import', () => {
    assert.throws(() => imports.memoryFolders(h, agent.id, { account: 'claude', project: 'bc' }), /human manager/);
    assert.throws(() => imports.memoryFolders(h, owner.id, { account: 'codex', project: 'bc' }), /Claude account/);
    assert.throws(() => imports.memoryFolderImport(h, owner.id, { account: 'claude', folder, scope: 'P:bc' }), /Preview/);
  });

  await check('retroactive import previews, writes, is idempotent and reports updates', () => {
    h.saveAdditionalWorkdirs(owner.id, 'project', 'bc', [cwd], 0);
    const { folders } = imports.memoryFolders(h, owner.id, { account: 'claude', project: 'bc' });
    assert.deepEqual(folders.map(f => [f.folder, f.count, f.path]), [[folder, fileLink ? 7 : 6, cwd]]);
    const first = imports.memoryFolderPreview(h, owner.id, { account: 'claude', folder, scope: 'P:bc' });
    assert.deepEqual(first.rows.filter(r => r.status !== 'skip').map(r => [r.key, r.status]), [['deploy-steps', 'new'], ['plain-note', 'new']]);
    const keys = first.rows.filter(r => r.status === 'new').map(r => r.key!);
    const done = imports.memoryFolderImport(h, owner.id, { account: 'claude', folder, scope: 'P:bc', keys });
    assert.deepEqual([done.added, done.updated], [['deploy-steps', 'plain-note'], []]);
    const stored = h.ctxGet(owner, 'P:bc', 'deploy-steps');
    assert.equal(stored.value, 'Run `npm run release`.');
    assert.equal(stored.summary, 'Ship with the release script');
    const again = imports.memoryFolderImport(h, owner.id, { account: 'claude', folder, scope: 'P:bc', keys });
    assert.deepEqual([again.added, again.updated, again.unchanged], [[], [], keys]);
    assert.equal(h.ctxIndex('project', h.project('bc').id).length, 2);
    write(join(memDir, 'plain-note.md'), 'Changed body\n');
    const changed = imports.memoryFolderPreview(h, owner.id, { account: 'claude', folder, scope: 'P:bc' });
    assert.deepEqual(changed.rows.filter(r => r.key).map(r => r.status), ['same', 'update']);
    const update = imports.memoryFolderImport(h, owner.id, { account: 'claude', folder, scope: 'P:bc', keys: ['plain-note'] });
    assert.deepEqual(update.updated, ['plain-note']);
    assert.equal(h.ctxGet(owner, 'P:bc', 'plain-note').value, 'Changed body');
  });

  await check('accounts read only their own profile', () => {
    const own = imports.memoryFolderPreview(h, owner.id, { account: 'claude-other', folder, scope: 'P:bc' });
    assert.deepEqual(own.rows.map(r => r.key), ['other-account']);
    assert.ok(!own.rows.some(r => r.key === 'deploy-steps'));
  });

  await check('session-import scopes default to the role project; company-wide roles offer role, projects and personal', () => {
    const bc = imports.memoryPreview(h, owner.id, { account: 'claude', cwd, position: 'pool' });
    assert.equal(bc.folder, folder);
    assert.deepEqual(bc.scopes.map(s => s.scope), ['P:bc', 'pool', 'worker']);
    assert.equal(bc.scope, 'P:bc');
    assert.deepEqual(bc.rows.filter(r => r.key).map(r => r.status), ['same', 'same']);
    const any = imports.memoryPreview(h, owner.id, { account: 'claude', cwd, position: 'any' });
    assert.deepEqual(any.scopes.map(s => s.scope), ['any', 'P:bc', 'worker']);
    assert.ok(any.rows.filter(r => r.key).every(r => r.status === 'new'));
    assert.throws(() => imports.memoryPreview(h, owner.id, { account: 'claude', cwd, position: 'pool', scope: 'agent-manager' }), /Choose where/);
    assert.equal(imports.memoryPreview(h, owner.id, { account: 'claude', cwd: join(cwd, 'none'), position: 'pool' }).folder, null);
  });

  // A real local Claude fork, as in the session-import suite, so the worker and its memories are imported together.
  const sessions = [randomUUID(), randomUUID()];
  const transcriptDir = join(profile, 'projects', folder);
  for (const id of sessions) writeFileSync(join(transcriptDir, id + '.jsonl'), JSON.stringify({ type: 'user', uuid: randomUUID(),
    parentUuid: null, isSidechain: false, sessionId: id, cwd, timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'Native history' } }) + '\n');
  const listed = new SessionImports([h], async () => sessions.map(id => ({ id, title: 'Claude session', cwd, model: 'claude-fixture' })),
    join(root, 'checkout'), join(root, 'tmp'));
  await check('session import writes memories into the chosen scope once, across sessions from the same folder', async () => {
    const rows = await listed.list(h, owner.id, 'claude');
    const row = rows.find(r => r.id === sessions[0])!;
    const base = { position: 'any', account: 'claude', id: row.id, profile: row.profile, cwd: row.cwd, launch: row.launch, confirmed: true };
    await assert.rejects(listed.import(h, owner.id, { ...base, name: 'Bad', handle: 'bad', memories: { scope: 'agent-manager', keys: [] } }), /Choose where/);
    assert.throws(() => h.staff('bad'));
    const first: any = await listed.import(h, owner.id, { ...base, name: 'First', handle: 'first',
      memories: { scope: 'worker', keys: ['deploy-steps', 'plain-note'] } });
    assert.equal(first.worker, '@first');
    assert.deepEqual(first.memories.added, ['deploy-steps', 'plain-note']);
    assert.equal(h.ctxGet(owner, '@first', 'deploy-steps').summary, 'Ship with the release script');
    // A second session from the same folder into the project that already holds these keys adds nothing.
    const second: any = await listed.import(h, owner.id, { ...base, id: sessions[1], name: 'Second', handle: 'second',
      memories: { scope: 'P:bc', keys: ['deploy-steps', 'plain-note'] } });
    assert.deepEqual([second.memories.added, second.memories.updated, second.memories.unchanged], [[], [], ['deploy-steps', 'plain-note']]);
    assert.deepEqual(h.ctxIndex('project', h.project('bc').id).map(e => e.key), ['deploy-steps', 'plain-note']);
    assert.equal((await listed.list(h, owner.id, 'claude')).length, 0);
  });

  await check('suggested folders come only from imported sessions of the same project', () => {
    h.defineProject({ slug: 'other', name: 'Other', by: owner.id });
    h.definePosition({ slug: 'other-pool', title: 'Other pool', kind: 'worker', project: 'other' });
    mkdirSync(join(root, 'other-repo'));
    const otherCwd = realpathSync.native(join(root, 'other-repo'));
    const otherFolder = mem.claudeProjectFolder(otherCwd);
    write(join(profile, 'projects', otherFolder, 'memory', 'other.md'), 'Other project only\n');
    h.importWorker({ by: owner.id, position: 'other-pool', name: 'Other worker', handle: 'other-worker', account: 'claude',
      model: 'claude-fixture', effort: null, source: randomUUID(), profile: h.db.get<{ p: string }>(
        `SELECT import_profile p FROM sessions WHERE import_profile IS NOT NULL LIMIT 1`)!.p, cwd: otherCwd });
    const forOther = imports.memoryFolders(h, owner.id, { account: 'claude', project: 'other' }).folders;
    assert.deepEqual(forOther.find(f => f.folder === otherFolder), { folder: otherFolder, count: 1, path: otherCwd, why: 'imported @other-worker' });
    const forBc = imports.memoryFolders(h, owner.id, { account: 'claude', project: 'bc' }).folders;
    assert.deepEqual(forBc.filter(f => f.path).map(f => f.folder), [folder], 'only this project\'s folder is starred');
    assert.equal(forBc.find(f => f.folder === otherFolder)?.path, null);
  });

  await check('companies with no runtime on this Serve cannot reach memory routes', () => {
    for (const key of ['POST /api/session-import/memories', 'POST /api/claude-memories/folders', 'POST /api/claude-memories/preview', 'POST /api/claude-memories/import'])
      assert.equal(secondaryAllows(key, undefined, {}), false);
  });

  await check('HTTP: interactive sessions can read memories; automation tokens, GET and untrusted origins are refused', async () => {
    const authDb = join(root, 'auth.db');
    const credentials = await seedFixtureLogin(authDb, [{ company_id: h.context.id, staff_id: owner.id }]);
    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'owner', port: 0, sessionImports: imports, authDb, publicOrigin: '', onListening }); });
    try {
      const cookie = await fixtureSession(web.url, credentials);
      const auth = new ServeAuth(authDb);
      let token: string;
      try { token = auth.createPat(1, { label: 'Fixture', scope: 'read_write' }).token; } finally { auth.close(); }
      const path = web.url + '/api/claude-memories/preview';
      const body = JSON.stringify({ account: 'claude', folder, scope: 'P:bc' });
      const json = { 'content-type': 'application/json' };
      const ok = await fetch(path, { method: 'POST', headers: { ...json, cookie, origin: web.url }, body });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.ok((await ok.json()).rows.some((r: { key: string }) => r.key === 'deploy-steps'));
      const login = await fetch(web.url + '/api/auth/login', { method: 'POST', headers: json,
        body: JSON.stringify({ ...credentials, mode: 'token' }) });
      assert.equal(login.status, 200);
      const client = await login.json();
      const preview = await fetch(path, { method: 'POST', headers: { ...json, authorization: 'Bearer ' + client.token }, body });
      assert.equal(preview.status, 200);
      assert.ok((await preview.json()).rows.some((r: { key: string }) => r.key === 'deploy-steps'));
      assert.equal((await fetch(path, { method: 'POST', headers: { ...json, cookie }, body })).status, 403);
      assert.equal((await fetch(path, { method: 'POST', headers: { ...json, cookie, origin: 'http://evil.example' }, body })).status, 403);
      assert.equal((await fetch(path, { headers: { cookie } })).status, 404);
      for (const route of ['claude-memories/preview', 'claude-memories/folders', 'claude-memories/import', 'session-import/memories']) {
        const r = await fetch(web.url + '/api/' + route, { method: 'POST', headers: { ...json, authorization: 'Bearer ' + token }, body });
        assert.equal(r.status, 403, route);
        assert.match((await r.json()).error, /Interactive sign-in/);
      }
      const imported = await fetch(web.url + '/api/session-import', { method: 'POST', headers: { ...json, authorization: 'Bearer ' + token },
        body: JSON.stringify({ memories: { scope: 'P:bc', keys: [] } }) });
      assert.equal(imported.status, 403);
    } finally { await web.close(); }
  });
} finally {
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`all ${passed} Claude memory import checks passed`);

// T-2: a role may name one project. Covers the migration on an older database, position_define, the role project as the
// default prompt context (the ticket's project still wins) and as the default project for tickets its agents file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = fs.mkdtempSync(join(tmpdir(), 'harness-role-project-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { callTool } = await import('../src/tools.ts');
const { startupDocuments } = await import('../src/startup-documents.ts');
const { managementValue } = await import('../src/management-resources.ts');
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);

let opened: InstanceType<typeof Harness> | undefined;
try {
  // ── migration: a database from before T-2 gains a nullable column; existing roles become company-wide ──
  const legacyPath = join(root, 'legacy.db');
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec(`CREATE TABLE positions (
    id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', role_prompt TEXT NOT NULL DEFAULT '',
    reports_to INTEGER REFERENCES positions(id), kind TEXT NOT NULL DEFAULT 'standing',
    model TEXT, can_manage INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    INSERT INTO positions (slug,title,created_at) VALUES ('old-role','Old role','2026-01-01');`);
  legacy.close();
  for (let open = 0; open < 2; open++) {   // a second open must find the column and change nothing
    const db = new DB(legacyPath);
    const column = db.all<{ name: string; notnull: number; dflt_value: string | null }>('PRAGMA table_info(positions)').filter(c => c.name === 'project_id');
    assert.equal(column.length, 1);
    assert.equal(column[0].notnull, 0); assert.equal(column[0].dflt_value, null);
    assert.deepEqual(db.all('PRAGMA foreign_key_list(positions)').filter((f: any) => f.from === 'project_id').map((f: any) => f.table), ['projects']);
    assert.equal(db.get<{ project_id: number | null }>(`SELECT project_id FROM positions WHERE slug='old-role'`)!.project_id, null);
    assert.equal(db.all('PRAGMA foreign_key_check').length, 0);
    db.raw.close();
  }
  ok('older database: nullable project_id added once, FK to projects, existing roles company-wide');

  // ── records ──
  const h = opened = new Harness(new DB(join(root, 'harness.db')));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'boss', kind: 'human', position: 'manager' });
  const boss = h.staff('boss').id;
  h.defineProject({ by: boss, slug: 'web', name: 'Web app' });
  h.defineProject({ by: boss, slug: 'server', name: 'Server' });
  for (const [slug, name, status] of [['done', 'Finished', 'complete'], ['held', 'Held', 'paused']]) {
    h.defineProject({ by: boss, slug, name }); h.defineProject({ by: boss, slug, status });   // status applies on update
  }

  callTool({ h, staffId: boss }, 'position_define', { slug: 'web-coder', title: 'Web coder', kind: 'worker', reports_to: 'manager', project: 'web' });
  assert.equal(h.position('web-coder').project_id, h.project('web').id);
  callTool({ h, staffId: boss }, 'position_define', { slug: 'web-coder', description: 'Builds the web app' });
  assert.equal(h.position('web-coder').project_id, h.project('web').id, 'omitted project leaves it unchanged');
  callTool({ h, staffId: boss }, 'position_define', { slug: 'web-coder', project: '' });
  assert.equal(h.position('web-coder').project_id, null, '"" makes the role company-wide');
  callTool({ h, staffId: boss }, 'position_define', { slug: 'web-coder', project: 'P:web' });
  assert.equal(h.position('web-coder').project_id, h.project('web').id);
  assert.throws(() => h.definePosition({ slug: 'web-coder', project: 'done' }), /complete/);
  assert.throws(() => h.definePosition({ slug: 'web-coder', project: 'nowhere' }), /No such project/);
  h.definePosition({ slug: 'held-role', title: 'Held role', project: 'held' });
  ok('position_define sets, keeps, clears and refuses project bindings (complete refused, paused allowed)');

  h.db.run(`UPDATE projects SET status='complete' WHERE slug='held'`);
  h.definePosition({ slug: 'held-role', description: 'still bound' });
  assert.equal(h.position('held-role').project_id, h.project('held').id, 'a role stays bound when its project completes');
  h.definePosition({ slug: 'held-role', project: 'held' });
  ok('a role already bound to a completed project keeps and may restate it');

  h.hire({ handle: 'nonmanager', kind: 'agent', position: 'web-coder', manager: 'boss' });
  assert.throws(() => callTool({ h, staffId: h.staff('nonmanager').id }, 'position_define', { slug: 'web-coder', project: '' }));
  assert.equal(h.position('web-coder').project_id, h.project('web').id);
  ok('position_define project binding still requires management rights');

  const scoped = managementValue(h, boss, { resource: 'positions', target: '*' }) as any[];
  assert.deepEqual(scoped.find(p => p.slug === 'web-coder').project, { slug: 'web', name: 'Web app' });
  assert.equal(scoped.find(p => p.slug === 'manager').project, null);
  ok('scoped positions projection carries the project read-only');

  // ── prompting: ticket project wins; role project is the default ──
  h.setStartupGuidance(boss, { company: { name: 'Fixture Co', text: 'Company text.' },
    projects: [{ slug: 'web', text: 'WEB PROJECT GUIDANCE' }, { slug: 'server', text: 'SERVER PROJECT GUIDANCE' }] });
  const worker = h.staff('nonmanager');
  const at = new Date().toISOString();
  const sessionId = Number(h.db.run(`INSERT INTO sessions (staff_id,position_id,status,created_at,updated_at) VALUES (?,?,?,?,?)`,
    worker.id, h.position('web-coder').id, 'idle', at, at).lastInsertRowid);
  const home = () => startupDocuments(h, h.session(sessionId), worker, h.position('web-coder'))!.homeText;
  let text = home();
  assert.match(text, /WEB PROJECT GUIDANCE/); assert.match(text, /Project: Web app/);
  const unprojected = h.createTicket({ by: boss, title: 'No project', project: '' });
  h.db.run('UPDATE tickets SET project_id=NULL WHERE id=?', unprojected);
  h.db.run('UPDATE sessions SET ticket_id=? WHERE id=?', unprojected, sessionId);
  assert.match(home(), /WEB PROJECT GUIDANCE/, 'ticket without project falls back to the role project');
  const serverTicket = h.createTicket({ by: boss, title: 'Server work', project: 'server' });
  h.db.run('UPDATE sessions SET ticket_id=? WHERE id=?', serverTicket, sessionId);
  text = home();
  assert.match(text, /SERVER PROJECT GUIDANCE/); assert.doesNotMatch(text, /WEB PROJECT GUIDANCE/); assert.match(text, /Project: Server/);
  const companyWide = startupDocuments(h, h.session(sessionId), worker, h.position('manager'))!.homeText;
  assert.match(companyWide, /SERVER PROJECT GUIDANCE/);
  h.db.run('UPDATE sessions SET ticket_id=NULL WHERE id=?', sessionId);
  assert.doesNotMatch(startupDocuments(h, h.session(sessionId), worker, h.position('manager'))!.homeText, /PROJECT GUIDANCE|Project:/);
  ok('startup guidance: ticket project wins, else role project, company-wide role with no ticket has none');

  // ── tickets the agent files default to its role project ──
  let out = callTool({ h, staffId: worker.id, sessionId }, 'ticket_create', { title: 'Filed by web coder' }) as string;
  const filed = Number(/T-(\d+)/.exec(out)![1]);
  assert.equal(h.ticket(filed).project_id, h.project('web').id);
  assert.match(out, /project: P:web \(from role\)/);
  out = callTool({ h, staffId: worker.id, sessionId }, 'ticket_create', { title: 'Explicit server', project: 'server' }) as string;
  assert.equal(h.ticket(Number(/T-(\d+)/.exec(out)![1])).project_id, h.project('server').id);
  assert.doesNotMatch(out, /from role/);
  out = callTool({ h, staffId: worker.id, sessionId }, 'ticket_create', { title: 'Child of server', parent: `T-${serverTicket}` }) as string;
  assert.equal(h.ticket(Number(/T-(\d+)/.exec(out)![1])).project_id, h.project('server').id, 'parent project beats role');
  assert.doesNotMatch(out, /from role/);
  h.db.run('UPDATE sessions SET ticket_id=? WHERE id=?', serverTicket, sessionId);
  out = callTool({ h, staffId: worker.id, sessionId }, 'issue_file', { title: 'Found while on server' }) as string;
  assert.equal(h.ticket(Number(/T-(\d+)/.exec(out)![1])).project_id, h.project('server').id, 'origin ticket beats role');
  h.db.run('UPDATE sessions SET ticket_id=? WHERE id=?', unprojected, sessionId);
  out = callTool({ h, staffId: worker.id, sessionId }, 'issue_file', { title: 'Found on unprojected work' }) as string;
  assert.equal(h.ticket(Number(/T-(\d+)/.exec(out)![1])).project_id, h.project('web').id);
  assert.match(out, /\(project: P:web \(from role\)\)/);
  ok('ticket_create/issue_file: explicit > parent > origin > role project, with a "(from role)" note');

  // no session: all current seats must share exactly one project; humans on company-wide roles get none
  assert.equal(h.roleProjectOf(worker.id), h.project('web').id);
  assert.equal(h.ticket(h.createTicket({ by: boss, title: 'Human ticket' })).project_id, null);
  h.definePosition({ slug: 'server-coder', title: 'Server coder', project: 'server' });
  h.seat(worker.id, 'server-coder');
  assert.equal(h.roleProjectOf(worker.id), null, 'seats in two projects: no default');
  assert.equal(h.roleProjectOf(worker.id, sessionId), h.project('web').id, 'the session position decides');
  const unpositioned = Number(h.db.run(`INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,?,?,?)`, worker.id, 'idle', at, at).lastInsertRowid);
  assert.equal(h.roleProjectOf(worker.id, unpositioned), null);
  assert.equal(h.roleProjectOf(boss, sessionId), h.roleProjectOf(boss), 'another person\'s session is ignored');
  ok('role project without a session: one shared project or none');

  // humans never take a project from their seats, even seated only in a project-bound role (C-854: agent-filed tickets)
  h.hire({ handle: 'web-person', kind: 'human', position: 'web-coder' });
  const person = h.staff('web-person').id;
  assert.equal(h.roleProjectOf(person), null);
  assert.equal(h.ticket(h.createTicket({ by: person, title: 'Filed by a human in a web role' })).project_id, null);
  out = callTool({ h, staffId: person }, 'ticket_create', { title: 'Human via tool' }) as string;
  assert.equal(h.ticket(Number(/T-(\d+)/.exec(out)![1])).project_id, null);
  assert.doesNotMatch(out, /from role/);
  ok('a human seated in a project-bound role files unprojected tickets');
} finally {
  opened?.db.raw.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`role-project: ${count} checks passed`);

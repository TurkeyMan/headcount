// Complete synthetic company/project/grant/record fixtures. No providers or children.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { Host } from '../src/host.ts';
import { recordsFor } from '../src/records.ts';
import { callTool } from '../src/tools.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = mkdtempSync(join(process.cwd(), '..', '.t92-records-'));
const fixtures: { h: Harness; host: Host; session: number; ticket: number; grant: string; profile: string }[] = [];
try {
  for (const id of ['alpha', 'beta']) {
    const h = new Harness(new DB(new CompanyContext(join(root, id), id)));
    const profile = join(h.context.home, 'synthetic-profile'); mkdirSync(profile);
    h.defineAccount({ name: 'synthetic-profile', provider: 'claude', kind: 'config_dir', value: profile });
    seedModelCatalog(h, 'synthetic-profile', 'claude-opus-5-5');
    h.definePosition({ slug: 'principal', title: `Principal ${id}`, can_manage: true });
    h.definePosition({ slug: 'worker', title: `Worker ${id}`, reports_to: 'principal', account: 'synthetic-profile' });
    h.hire({ handle: 'operator', kind: 'human', position: 'principal' });
    h.hire({ handle: 'worker', kind: 'agent', position: 'worker' });
    const by = h.staff('operator').id;
    h.defineProject({ by, slug: 'same-project', name: `Project ${id}`, lead: 'operator' });
    const grant = join(root, `repo-${id}`); mkdirSync(grant);
    const ticket = h.createTicket({ by, title: `Ticket ${id}`, project: 'same-project', assignee: 'worker', workdirs: [grant] });
    const session = h.queuePrompt(h.staff('worker').id, `Synthetic ${id}`, { ticket_id: ticket });
    const host = new Host(h, { log: () => {} });
    (host as any).runClaude = async () => ({});
    (host as any).runCodex = async () => ({});
    await host.runTurn(session);
    fixtures.push({ h, host, session, ticket, grant, profile });
  }
  const [a, b] = fixtures;
  assert.equal(a.session, b.session); assert.equal(a.ticket, b.ticket);
  assert.equal(a.h.project('same-project').id, b.h.project('same-project').id);
  assert.equal(a.h.position('worker').id, b.h.position('worker').id);
  assert.equal(a.h.staff('worker').id, b.h.staff('worker').id);
  assert.equal(a.h.project('same-project').name, 'Project alpha');
  assert.equal(b.h.project('same-project').name, 'Project beta');
  assert.equal(a.h.ticket(a.ticket).title, 'Ticket alpha');
  assert.equal(b.h.ticket(b.ticket).title, 'Ticket beta');
  assert.equal(a.h.position('worker').title, 'Worker alpha');
  assert.equal(b.h.position('worker').title, 'Worker beta');
  for (const [current, other] of [[a, b], [b, a]]) {
    const worker = current.h.staff('worker').id;
    assert.deepEqual(current.h.grantedDirs(worker), [current.grant]);
    assert.ok(!current.h.writableDirs(current.session).includes(other.grant));
    const policy = (current.host as any).policy(current.session);
    assert.equal((await policy('Write', { file_path: join(current.grant, 'owned.txt') }, {})).behavior, 'allow');
    assert.equal((await policy('Write', { file_path: join(other.grant, 'foreign.txt') }, {})).behavior, 'deny');
    assert.equal((await policy('Write', { file_path: join(other.h.context.home, 'private.txt') }, {})).behavior, 'deny');
    const env = current.h.context.childEnv({ HARNESS_HOME: other.h.context.home, HARNESS_COMPANY: other.h.context.id });
    assert.equal(env.HARNESS_HOME, current.h.context.home); assert.equal(env.HARNESS_COMPANY, current.h.context.id);
    const projectStatus = callTool({ h: current.h, staffId: current.h.staff('operator').id }, 'project_status', { project: 'same-project' });
    assert.match(projectStatus, new RegExp(`Project ${current.h.context.id}`));
    assert.doesNotMatch(projectStatus, new RegExp(`Project ${other.h.context.id}`));
  }
  console.log('PASS identical project/ticket/role/staff IDs, company-bound lookup/grants/env and denied foreign workspace');

  for (const fixture of fixtures) {
    const { h, host, session, profile } = fixture;
    const R = recordsFor(h.context), nid = 'same-native-id';
    const nativeDir = join(profile, 'projects', R.claudeProjectDir(h.session(session).home_dir!));
    mkdirSync(nativeDir, { recursive: true });
    const entry = { type: 'user', uuid: 'same-entry-id', sessionId: nid, message: { role: 'user', content: `Private ${h.context.id}` } };
    writeFileSync(join(nativeDir, `${nid}.jsonl`), JSON.stringify(entry) + '\n');
    h.db.run('UPDATE sessions SET sdk_session_id=? WHERE id=?', nid, session);
    host.captureRecord(h.session(session));
    host.captureRecord(h.session(session));
    assert.equal(R.claudeEntries(session, nid).length, 1, 'Claude reimport remains idempotent');
    assert.equal(R.readRecord(session)[0].seq, 1, 'record cache/sequence cannot collide across companies');
    assert.equal((await R.claudeStore(session).load({ sessionId: nid }))?.length, 1);
    assert.ok(R.compressRecord(session));
    assert.ok(existsSync(R.compressedPath(session))); assert.ok(!existsSync(R.recordPath(session)));
    R.recordMark(session, { type: 'synthetic-wake', company: h.context.id });
    assert.ok(existsSync(R.recordPath(session)), 'new writes append plain beside compressed part');
    R.forgetRecord(session);
    assert.equal(R.importClaude(session, nid, profile, h.session(session).home_dir), 0, 'dedup survives compressed cache reconstruction');
    const rollout = join(h.context.home, 'synthetic-rollout.jsonl');
    writeFileSync(rollout, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `Final ${h.context.id}` }] } }) + '\n');
    h.db.run('UPDATE sessions SET runtime=?,sdk_session_id=? WHERE id=?', 'codex', 'same-codex-id', session);
    (host as any).codexPaths.set('same-codex-id', rollout);
    // This is the same owner-bound capture method retained at runCodex's final boundary.
    host.captureRecord(h.session(session)); host.captureRecord(h.session(session));
    assert.equal(R.codexItems(session, 'same-codex-id').length, 1);
    assert.deepEqual(R.readRecord(session).map(line => line.seq), [1, 2, 3]);
    const visible = callTool({ h, staffId: h.staff('operator').id }, 'record_read', { session });
    assert.match(visible, new RegExp(`Private ${h.context.id}`));
    assert.match(visible, new RegExp(`Final ${h.context.id}`));
    const foreign = h.context.id === 'alpha' ? 'beta' : 'alpha';
    assert.doesNotMatch(visible, new RegExp(`Private ${foreign}|Final ${foreign}`));
  }
  const Ra = recordsFor(a.h.context), Rb = recordsFor(b.h.context);
  const untouched = readFileSync(Rb.recordPath(b.session));
  Ra.recordMark(a.session, { type: 'alpha-only' });
  assert.deepEqual(readFileSync(Rb.recordPath(b.session)), untouched);
  assert.equal(Rb.readRecord(b.session).length, 3);
  console.log('PASS per-company cache, plain+zstd record parts, synchronous import/final capture, dedup/reopen and record_read authorization context');
  console.log(`Retained synthetic evidence: ${root}`);
} finally { for (const fixture of fixtures) fixture.h.db.raw.close(); }

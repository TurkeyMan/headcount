import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { DB } from '../src/db.ts';
import { CompanyContext } from '../src/company.ts';
import { Harness } from '../src/harness.ts';
import { callTool } from '../src/tools.ts';
import { recordFinalisationArtifact, recordFinalisationPlan, recordFinalisationObservation, readFinalisationMetadata } from '../src/finalisation-metadata.ts';
import { canonicalJson, hashValue, validateMetadataHash } from '../src/finalisation-metadata-format.ts';
import { startWeb } from '../src/web.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

if (process.argv[2] === '--metadata-mcp') {
  const h = new Harness(new DB(new CompanyContext(process.argv[3]!, 'metadata-A')));
  const { serveStdio } = await import('../src/mcp.ts');
  await serveStdio({ h, staffId: Number(process.argv[4]) });
} else if (process.argv[2] === '--metadata-worker') {
  const [, , , home, actor, ticket, tool, input] = process.argv;
  const h = new Harness(new DB(new CompanyContext(home!, 'metadata-A')));
  process.send!({ ready: true });
  await once(process, 'message');
  try { process.send!({ ok: true, value: JSON.parse(callTool({ h, staffId: Number(actor) }, tool!, { ticket: Number(ticket), input: JSON.parse(input!) })) }); }
  catch (e) { process.send!({ ok: false, error: String(e) }); }
  finally { h.db.raw.close(); process.disconnect!(); }
} else {
  const root = mkdtempSync(resolve('..', 'test-finalisation-metadata-'));
  const context = new CompanyContext(join(root, 'company-A'), 'metadata-A'), h = new Harness(new DB(context));
  seedModelCatalog(h, 'claude', 'claude-opus-5-5');
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  h.definePosition({ slug: 'reviewer', title: 'Reviewer', kind: 'worker' });
  const boss = h.hire({ handle: 'boss', kind: 'human' }).id;
  const coder = h.hire({ handle: 'coder', kind: 'agent', position: 'coder', manager: 'boss' }).id;
  const outsider = h.hire({ handle: 'outsider', kind: 'agent', position: 'coder', manager: 'boss' }).id;
  const tid = h.createTicket({ by: boss, assignee: 'coder', title: 'Metadata fixture' });
  const other = h.createTicket({ by: boss, assignee: 'coder', title: 'Other fixture' });
  const call = (name: string, input: unknown, by = coder, ticket = tid, extra = {}) => JSON.parse(callTool({ h, staffId: by }, name, { ticket, input, ...extra }));
  const get = (kind: 'artifact' | 'plan' | 'step', id: number) => readFinalisationMetadata(h, tid, kind, id) as any;
  const aToken = (r: any) => ({ id: r.id, version: r.version, hash: r.hash });
  const token = (r: any) => ({ id: r.id, hash: r.hash });
  const counts = () => ['events','finalisation_artifacts','finalisation_plans','finalisation_steps','items'].map(t => h.db.get<any>(`SELECT COUNT(*) n FROM ${t}`)!.n);
  const deny = (fn: () => unknown, message?: RegExp) => { const before = counts(); if (message) assert.throws(fn, message); else assert.throws(fn); assert.deepEqual(counts(), before); };
  let n = 0; const ok = (name: string) => console.log(`ok metadata ${++n} - ${name}`);
  const declaredPath = join(root, 'never-created-artifact');
  const declaration = { request_key: 'artifact-root', predecessor: null, state: 'declared', kind: 'repository',
    identity: { path: declaredPath, root: declaredPath }, evidence_refs: [`T-${tid}`], reason: 'Unverified declaration, not ownership or permission' };
  const a = call('finalisation_artifact_record', declaration);
  assert.equal(a.state, 'declared'); assert.equal(a.execution_authority, 'none'); assert.equal(a.finalised, false); assert.equal(existsSync(declaredPath), false);
  const after = counts(); assert.equal(call('finalisation_artifact_record', declaration).id, a.id); assert.deepEqual(counts(), after);
  deny(() => call('finalisation_artifact_record', { ...declaration, reason: 'changed under same key' }), /request key/);
  deny(() => call('finalisation_artifact_record', { ...declaration, request_key: 'attest-denied', state: 'operator_attested_metadata' }), /authorized/);
  deny(() => call('finalisation_artifact_record', { ...declaration, request_key: 'foreign-actor' }, outsider), /authorized/);
  for (const field of ['approved_by','execution_enabled','intent','succeeded','finalised','company_id','recorded_by']) {
    deny(() => call('finalisation_artifact_record', { ...declaration, request_key: 'bad-' + field, [field]: true }));
    deny(() => call('finalisation_artifact_record', declaration, coder, tid, { [field]: true }));
    deny(() => recordFinalisationArtifact(h, coder, tid, { ...declaration, [field]: true }));
  }
  for (const name of ['finalisation_execute','finalisation_approve','finalisation_finalise']) deny(() => call(name, declaration));
  ok('strict model/tool boundaries, roles, no execution states and exact retry idempotence');

  const ref = h.saveCodeRef(tid, coder, { local_path: declaredPath, branch: 'refs/heads/ticket/T-76', base_ref: 'refs/heads/master' });
  h.reviewRequest(coder, tid, undefined, { commit: '1'.repeat(40), prs: [], brief: 'Immutable fixture source' });
  const review = h.db.get<any>('SELECT * FROM review_rounds WHERE ticket_id=?', tid)!;
  const uToken = (r: any) => ({ request_event_id: r.request_event_id, source_id: r.source_id, result_event_id: r.result_event_id, superseded_at: r.superseded_at });
  const planInput = { request_key: 'plan-root', predecessor: null, disposition: 'proposal', units: [uToken(review)], artifacts: [aToken(a)],
    code_refs: [{ id: ref.id, version: ref.version }], considered_actions: ['ownership_review'], evidence_refs: [`T-${tid}`], reason: 'Snapshot only; coverage unverified' };
  const p = call('finalisation_plan_record', planInput);
  const frozen = p.canonical_json;
  assert.equal(p.status, 'needs_evidence'); assert.equal(JSON.parse(frozen).payload.completeness, 'unverified');
  assert.equal(JSON.parse(frozen).payload.artifacts[0].canonical_json, a.canonical_json);
  deny(() => call('finalisation_plan_record', { ...planInput, request_key: 'wrong-ticket' }, coder, other));
  deny(() => call('finalisation_plan_record', { ...planInput, request_key: 'missing-ref-set', code_refs: [] }));
  deny(() => call('finalisation_plan_record', { ...planInput, request_key: 'forged-grant', allowed_actions: ['remove'] }));
  for (const field of ['approved_by','execution_enabled','grant','intent','succeeded','finalised','company_id','recorded_by']) {
    deny(() => call('finalisation_plan_record', { ...planInput, [field]: true }, boss));
    deny(() => call('finalisation_plan_record', planInput, boss, tid, { [field]: true }));
  }
  const observation = { request_key: 'observe-1', plan: token(p), artifact: aToken(a), step_name: 'ownership_review', previous: null,
    classification: 'simulated', evidence_refs: [`T-${tid}`], reason: 'Hypothetical metadata, never actual execution' };
  const s = call('finalisation_observation_record', observation);
  assert.equal(s.attempt_no, 1); assert.equal(s.classification, 'simulated');
  assert.equal(call('finalisation_observation_record', observation).id, s.id);
  for (const classification of ['intent','running','succeeded','Finalised']) deny(() => call('finalisation_observation_record', { ...observation, request_key: 'bad-state-' + classification, classification }));
  for (const field of ['approved_by','execution_enabled','grant','intent','succeeded','finalised','company_id','recorded_by']) {
    deny(() => call('finalisation_observation_record', { ...observation, [field]: true }, boss));
    deny(() => call('finalisation_observation_record', observation, boss, tid, { [field]: true }));
  }
  deny(() => call('finalisation_observation_record', { ...observation, request_key: 'stale-tail' }), /CAS/);
  const s2 = call('finalisation_observation_record', { ...observation, request_key: 'observe-2', previous: { attempt_no: 1, hash: s.hash }, classification: 'blocked' });
  assert.equal(s2.attempt_no, 2); assert.equal(get('step', s.id).classification, 'simulated');
  const alienArtifact = call('finalisation_artifact_record', { ...declaration, request_key: 'not-in-plan' });
  deny(() => call('finalisation_observation_record', { ...observation, request_key: 'not-a-member', artifact: aToken(alienArtifact) }));
  ok('atomic full-source snapshot, exact membership and metadata-only journal attempts');

  h.submitReview(review.reviewer_id, tid, review.round, review.source_id, { verdict: 'pass', summary: 'Fixture PASS', findings: [], report: 'Metadata fixture proof' });
  assert.equal(get('plan', p.id).status, 'stale'); assert.equal(get('plan', p.id).canonical_json, frozen);
  deny(() => call('finalisation_observation_record', { ...observation, request_key: 'review-drift', previous: { attempt_no: 2, hash: s2.hash } }));
  const completed = h.db.get<any>('SELECT * FROM review_rounds WHERE request_event_id=?', review.request_event_id)!;
  const p2 = call('finalisation_plan_record', { ...planInput, request_key: 'plan-replace', predecessor: token(p), units: [uToken(completed)] });
  assert.equal(get('plan', p.id).status, 'superseded'); assert.equal(get('plan', p.id).canonical_json, frozen);
  assert.equal(call('finalisation_plan_record', planInput).id, p.id, 'retry returns retained original, never reactivates it');
  deny(() => call('finalisation_plan_record', { ...planInput, request_key: 'backward-supersession', predecessor: token(p), units: [uToken(completed)] }));
  const ref2 = h.saveCodeRef(tid, coder, { title: 'new pointer version' }, ref.id, ref.version);
  assert.equal(get('plan', p2.id).status, 'stale');
  const p3 = call('finalisation_plan_record', { ...planInput, request_key: 'plan-ref-new', predecessor: token(p2), units: [uToken(completed)], code_refs: [{ id: ref2.id, version: ref2.version }] });
  const a2 = call('finalisation_artifact_record', { ...declaration, request_key: 'artifact-v2', predecessor: aToken(a), state: 'operator_attested_metadata' }, boss);
  assert.equal(a2.version, 2); assert.equal(get('artifact', a.id).current, false); assert.equal(get('plan', p3.id).status, 'stale');
  deny(() => call('finalisation_artifact_record', { ...declaration, request_key: 'stale-artifact', predecessor: aToken(a) }));
  ok('review/reference/artifact drift, immutable histories and one-way supersession');

  function rawInsert(kind: 'artifact' | 'plan' | 'step', original: any, mutate: (r: any, body: any) => void, badHash = false) {
    const table = kind === 'artifact' ? 'finalisation_artifacts' : kind === 'plan' ? 'finalisation_plans' : 'finalisation_steps';
    h.db.tx(() => {
      const r = { ...h.db.get<any>(`SELECT * FROM ${table} WHERE id=?`, original.id) }; delete r.id;
      const body = JSON.parse(r.canonical_json); r.request_key = body.request_key = 'raw-' + Math.random().toString(16).slice(2);
      mutate(r, body); r.canonical_json = canonicalJson(body); r.hash = hashValue(kind, body);
      if (badHash) r.hash = '0'.repeat(64);
      r.metadata_event_id = h.emit({ type: `finalisation.metadata.${kind}`, entity: ['ticket', tid], actor: coder, summary: 'Fixture raw write',
        payload: { company: r.company_id, hash: r.hash, request_key: r.request_key } });
      r.recorded_at = h.db.get<any>('SELECT created_at FROM events WHERE id=?', r.metadata_event_id)!.created_at;
      const keys = Object.keys(r); h.db.run(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, ...Object.values(r) as any[]);
    });
  }
  deny(() => rawInsert('artifact', a, (r, b) => { r.state = b.payload.state = 'approved'; }));
  deny(() => rawInsert('artifact', a, (r, b) => { r.execution_authority = b.execution_authority = 'granted'; }));
  deny(() => rawInsert('artifact', a, (r) => { r.company_id = 'other-company'; }));
  deny(() => rawInsert('artifact', a, (_r, b) => { b.finalised = true; }));
  deny(() => rawInsert('artifact', a, () => {}, true));
  deny(() => rawInsert('step', s, (r, b) => { r.classification = b.payload.classification = 'succeeded'; }));
  for (const table of ['finalisation_artifacts','finalisation_plans','finalisation_steps']) {
    deny(() => h.db.run(`UPDATE ${table} SET recorded_at='overwrite'`), /Immutable/);
    deny(() => h.db.run(`DELETE FROM ${table}`), /Immutable/);
  }
  assert.throws(() => validateMetadataHash('artifact', JSON.stringify(JSON.parse(a.canonical_json), null, 2)), /Noncanonical/);
  assert.equal(hashValue('test', { z: 1, a: 'λ' }), hashValue('test', { a: 'λ', z: 1 }));
  assert.notEqual(hashValue('test', { a: 'λ' }), hashValue('other', { a: 'λ' }));
  ok('intact DB rejects forged authority/outcomes, cross-boundary envelopes and history mutation');

  const contextB = new CompanyContext(join(root, 'company-B'), 'metadata-B'), hb = new Harness(new DB(contextB));
  hb.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
  const bb = hb.hire({ handle: 'boss', kind: 'human' }).id; hb.hire({ handle: 'coder', kind: 'agent', position: 'coder', manager: 'boss' });
  const bt = hb.createTicket({ by: bb, assignee: 'coder', title: 'Overlapping numeric ticket' }); assert.equal(bt, tid);
  assert.throws(() => readFinalisationMetadata(hb, bt, 'artifact', a.id), /missing|another company/);
  const ba = recordFinalisationArtifact(hb, hb.staff('coder').id, bt, declaration);
  assert.equal(ba.id, a.id); assert.notEqual(ba.hash, a.hash);
  assert.throws(() => recordFinalisationArtifact(hb, hb.staff('coder').id, bt, { ...declaration, request_key: 'cross-company-token', predecessor: aToken(a) }), /CAS/);
  hb.db.raw.close();

  async function race(ticket: number, tool: string, inputs: object[]) {
    const children = inputs.map(input => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename, '--metadata-worker', context.home, String(coder), String(ticket), tool, JSON.stringify(input)],
      { stdio: ['ignore','pipe','pipe','ipc'], windowsHide: true }));
    const ready = children.map(p => new Promise<void>((resolve, reject) => { p.once('error', reject); p.once('message', () => resolve()); }));
    await Promise.all(ready);
    const results = children.map(p => new Promise<any>((resolve, reject) => { p.once('message', resolve); p.once('error', reject); }));
    const exits = children.map(p => once(p, 'close')); children.forEach(p => p.send('go'));
    const values = await Promise.all(results); await Promise.all(exits);
    assert.equal(values.filter(v => v.ok).length, 1, JSON.stringify(values)); return values.find(v => v.ok).value;
  }
  const raceTicket = h.createTicket({ by: boss, assignee: 'coder', title: 'Concurrency metadata' });
  const racePlan = { ...planInput, units: [], artifacts: [], code_refs: [], evidence_refs: [], predecessor: null };
  const winner = await race(raceTicket, 'finalisation_plan_record', [{ ...racePlan, request_key: 'race-root-1' }, { ...racePlan, request_key: 'race-root-2' }]);
  await race(raceTicket, 'finalisation_plan_record', [{ ...racePlan, request_key: 'race-next-1', predecessor: token(winner) }, { ...racePlan, request_key: 'race-next-2', predecessor: token(winner) }]);
  const ar = await race(tid, 'finalisation_artifact_record', [{ ...declaration, predecessor: aToken(a2), request_key: 'race-artifact-1' }, { ...declaration, predecessor: aToken(a2), request_key: 'race-artifact-2' }]);
  const pp = call('finalisation_plan_record', { ...planInput, request_key: 'fresh-for-attempt-race', predecessor: token(p3), artifacts: [aToken(ar)], units: [uToken(completed)], code_refs: [{ id: ref2.id, version: ref2.version }] });
  const so = { ...observation, plan: token(pp), artifact: aToken(ar) };
  const sw = await race(tid, 'finalisation_observation_record', [{ ...so, request_key: 'race-attempt-1' }, { ...so, request_key: 'race-attempt-2' }]);
  deny(() => rawInsert('step', sw, (r, b) => { r.attempt_no = b.payload.attempt_no = 2; r.classification = b.payload.classification = 'succeeded'; }));
  deny(() => rawInsert('plan', pp, (r, b) => { r.prior_plan_id = b.payload.prior_plan_id = pp.id; b.payload.artifacts[0].version++; }));
  ok('two-process root/replacement/artifact/attempt CAS races have exactly one winner');

  const sideEffect = () => { throw Error('Forbidden side-effect path invoked'); };
  const saved = { rm: fs.rmSync, rename: fs.renameSync, unlink: fs.unlinkSync, stat: fs.statSync, realpath: fs.realpathSync,
    spawn: childProcess.spawn, exec: childProcess.execFileSync, fetch: globalThis.fetch };
  try {
    fs.rmSync = fs.renameSync = fs.unlinkSync = sideEffect as any; fs.statSync = sideEffect as any; fs.realpathSync = sideEffect as any;
    childProcess.spawn = sideEffect as any; childProcess.execFileSync = sideEffect as any; globalThis.fetch = sideEffect as any; syncBuiltinESMExports();
    const pure = call('finalisation_artifact_record', { ...declaration, request_key: 'no-side-effects' });
    assert.equal(pure.execution_authority, 'none');
    call('finalisation_observation_record', { ...so, request_key: 'pure-observation', previous: { attempt_no: sw.attempt_no, hash: sw.hash }, classification: 'note' });
  } finally {
    fs.rmSync = saved.rm; fs.renameSync = saved.rename; fs.unlinkSync = saved.unlink; fs.statSync = saved.stat; fs.realpathSync = saved.realpath;
    childProcess.spawn = saved.spawn; childProcess.execFileSync = saved.exec; globalThis.fetch = saved.fetch; syncBuiltinESMExports();
  }
  ok('metadata records do not touch declared paths, processes, network or removal primitives');

  const cli = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning','src/cli.ts','--as','coder','finalisation_artifact_record', `ticket=T-${tid}`,
    `input=${JSON.stringify({ ...declaration, request_key: 'cli-record' })}`], { encoding: 'utf8', env: { ...process.env, HARNESS_HOME: context.home, HARNESS_COMPANY: context.id } });
  assert.equal(cli.status, 0, cli.stderr); assert.equal(JSON.parse(cli.stdout).execution_authority, 'none');
  const cliDeny = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning','src/cli.ts','--as','coder','finalisation_artifact_record', `ticket=T-${tid}`,
    `input=${JSON.stringify({ ...declaration, request_key: 'cli-forge' })}`, 'finalised=true'], { encoding: 'utf8', env: { ...process.env, HARNESS_HOME: context.home, HARNESS_COMPANY: context.id } });
  assert.notEqual(cliDeny.status, 0);
  const probe = createServer(); probe.listen(0,'127.0.0.1'); await once(probe,'listening'); const port = (probe.address() as { port: number }).port; await new Promise<void>(r => probe.close(() => r()));
  const web = startWeb(h, { me: 'coder', port });
  try {
    const post = (body: object) => fetch(web.url + '/api/tool/finalisation_artifact_record', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ ticket: tid, input: { ...declaration, request_key: 'http-record' } })).status, 200);
    const before = counts(); assert.equal((await post({ ticket: tid, input: declaration, finalised: true })).status, 400); assert.deepEqual(counts(), before);
  } finally { web.close(); }
  const client = new Client({ name: 'metadata-regression', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', resolve('test/finalisation-metadata.ts'), '--metadata-mcp', context.home, String(coder)], stderr: 'pipe' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.find(t => t.name === 'finalisation_artifact_record')!.inputSchema.additionalProperties, false);
    const result = await client.callTool({ name: 'finalisation_artifact_record', arguments: { ticket: tid, input: { ...declaration, request_key: 'mcp-record' } } });
    assert.notEqual(result.isError, true);
    const before = counts();
    const forged = await client.callTool({ name: 'finalisation_artifact_record', arguments: { ticket: tid, input: { ...declaration, request_key: 'mcp-forged' }, finalised: true } });
    assert.equal(forged.isError, true); assert.deepEqual(counts(), before);
  } finally { await client.close(); }
  ok('normal CLI, HTTP and actual stdio MCP preserve strict identity-bound metadata semantics');
  assert.equal(existsSync(declaredPath), false);
  const beforeClose = counts(), oldBytes = h.db.get<any>('SELECT canonical_json FROM finalisation_plans WHERE id=?', p.id)!.canonical_json;
  h.db.raw.close(); const reopened = new DB(context); assert.equal(reopened.get<any>('SELECT canonical_json FROM finalisation_plans WHERE id=?', p.id)!.canonical_json, oldBytes);
  assert.equal(reopened.get<any>('SELECT COUNT(*) n FROM finalisation_steps')!.n, beforeClose[3]); reopened.raw.close();
  const rollbackContext = new CompanyContext(join(root, 'rollback'), 'metadata-rollback'); fs.mkdirSync(rollbackContext.home);
  const sentinel = new DatabaseSync(rollbackContext.dbPath); sentinel.exec("CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('preserve');"); sentinel.close();
  const execute = DatabaseSync.prototype.exec;
  try {
    DatabaseSync.prototype.exec = function(this: DatabaseSync, sql: string) { execute.call(this, sql); if (sql.includes('CREATE TABLE IF NOT EXISTS finalisation_steps')) throw Error('Injected initialization failure'); };
    assert.throws(() => new DB(rollbackContext), /Injected/);
  } finally { DatabaseSync.prototype.exec = execute; }
  const raw = new DatabaseSync(rollbackContext.dbPath);
  assert.equal(raw.prepare('SELECT value FROM sentinel').get()!.value, 'preserve');
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'finalisation_%'").get()!.n, 0); raw.close();
  const completedDb = new DB(rollbackContext); completedDb.raw.close();
  ok('additive initialization failure rolls back schema atomically and preserves existing data');
  writeFileSync(join(root, 'report.json'), JSON.stringify({ checks: n, mode: 'metadata', execution_authority: 'none', declaredPathWasNeverCreated: true, historyCounts: beforeClose }, null, 2));
  console.log(`All ${n} metadata groups passed; retained isolated DBs/report: ${root}`);
}

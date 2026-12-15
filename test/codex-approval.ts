import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ConnectorApprovals } from '../src/connector-approvals.ts';
import { ConnectorGrants } from '../src/connector-grants.ts';
import type { ConnectorScope } from '../src/connector-grants.ts';
import { seedModelCatalog } from './fixtures/model-catalog.ts';

const root = mkdtempSync(join(tmpdir(), 'harness-codex-approval-'));
process.env.HARNESS_HOME = root;
process.env.CODEX_APPROVAL_TEST_ROOT = root;
process.env.HARNESS_CODEX_BIN = fileURLToPath(new URL('./fixtures/codex-approval.mjs', import.meta.url));
delete process.env.HARNESS_CODEX_NETWORK;
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { recordsFor } = await import('../src/records.ts');
const h = new Harness(new DB(join(root, 'harness.db')));
h.defineAccount({ name: 'codex', provider: 'codex', kind: 'default' });
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker' });
h.definePosition({ slug: 'confined-coder', title: 'Confined coder', kind: 'worker', codex_sandbox: 'confined' });
h.definePosition({ slug: 'full-coder', title: 'Full coder', kind: 'worker', codex_sandbox: 'full' });
h.definePosition({ slug: 'offline-coder', title: 'Offline coder', kind: 'worker', network: false });

const broker = new ConnectorApprovals(10_000);
const hostOptions = { codexSandbox: 'confined' as const, log: () => {}, debounceMs: 0, sharedWorkdirs: [] };
const github = { connectorId: 'github-fixture', linkId: 'fixture-link' };
const host = new Host(h, { ...hostOptions, connectorApprovals: { broker, github } });
const company = h.context.id;
const decisions = (session: number) => recordsFor(h.context).readRecord(session)
  .filter(row => row.e.type === 'connector-approval').map(row => row.e.decision);

function start(scenario: string, implementation = host, position = 'coder') {
  const worker = h.hire({ handle: scenario, kind: 'agent', position });
  h.setStaff(worker.handle, { account: 'codex' });
  const session = h.queuePrompt(worker.id, scenario, { position });
  return { session, turn: implementation.runTurn(session) };
}

async function pending(session: number, approvals = broker) {
  for (let i = 0; i < 500; i++) {
    const card = approvals.list(company).find(card => card.session === session);
    if (card) return card;
    await delay(10);
  }
  assert.fail(`No pending approval for S-${session}`);
}

try {
  const approved = start('allow', new Host(h, { ...hostOptions, codexSandbox: 'full', connectorApprovals: { broker, github } }), 'confined-coder');
  const card = await pending(approved.session);
  assert.equal(card.agent, 'allow');
  assert.equal(card.providerRequest, 'approval');
  assert.equal(broker.attention(company)[0]?.reason, 'Allow this fixture action?');
  assert.deepEqual(broker.attention('another-company'), []);
  assert.deepEqual(card.action, { ...github, tool: 'github_create_pull_request', arguments: {
    repository_full_name: 'fixture/example', head: 'ticket/fixture', base: 'master', title: 'Fixture draft', draft: true,
  } });
  assert.equal(existsSync(join(root, 'allow')), false, 'the action waits');
  assert.equal(broker.decide('another-company', card.id, 'allow'), false);

  const denied = start('deny');
  const fileCard = await pending(denied.session);
  assert.equal(broker.decide(company, fileCard.id, 'deny'), true);
  await denied.turn;
  assert.deepEqual(decisions(denied.session), ['deny']);
  assert.equal(existsSync(join(root, 'deny')), false);
  assert.equal(broker.list(company)[0]?.id, card.id, 'the unrelated approval is still pending');

  assert.equal(broker.decide(company, card.id, 'allow'), true);
  assert.equal(broker.decide(company, card.id, 'allow'), false);
  await approved.turn;
  assert.equal(h.session(approved.session).error, null);
  assert.deepEqual(decisions(approved.session), ['allow']);
  assert.equal(existsSync(join(root, 'allow')), true);

  const timeout = start('timeout', new Host(h, { ...hostOptions, connectorApprovals: { broker: new ConnectorApprovals(30), github } }));
  await timeout.turn;
  assert.equal(h.session(timeout.session).error, null);
  assert.deepEqual(decisions(timeout.session), ['timeout']);
  assert.equal(existsSync(join(root, 'timeout')), false);

  const disabled = start('disabled', new Host(h, hostOptions));
  await disabled.turn;
  assert.equal(h.session(disabled.session).error, null);
  assert.deepEqual(decisions(disabled.session), []);
  assert.equal(existsSync(join(root, 'disabled')), false);

  const offline = [
    start('network-role-off', host, 'offline-coder'),
    start('network-operator-off', new Host(h, { ...hostOptions, codexNetwork: false, connectorApprovals: { broker, github } })),
  ];
  for (const test of offline) {
    await test.turn;
    assert.equal(h.session(test.session).error, null);
    assert.deepEqual(decisions(test.session), []);
  }
  assert.deepEqual(broker.list(company), []);
  assert.equal(existsSync(join(root, 'network-role-off')), false);
  assert.equal(existsSync(join(root, 'network-operator-off')), false);

  const fullBroker = new ConnectorApprovals(10_000);
  let fullBrokerRequests = 0;
  const requestFullApproval = fullBroker.request.bind(fullBroker);
  fullBroker.request = (...args) => {
    fullBrokerRequests++;
    return requestFullApproval(...args);
  };
  const fullAccessHost = new Host(h, {
    ...hostOptions, connectorApprovals: { broker: fullBroker, github },
  });
  const fullAccess = start('full-access', fullAccessHost, 'full-coder');
  await fullAccess.turn;
  assert.equal(h.session(fullAccess.session).error, null, 'provider completed after the immediate refusal');
  assert.equal(fullBrokerRequests, 0, 'full-access requests never reach the broker');
  assert.deepEqual(fullBroker.list(company), []);
  assert.equal(existsSync(join(root, 'full-access')), false, 'connector action did not dispatch');

  for (const scenario of ['wrong-link', 'wrong-args']) {
    const refused = start(scenario);
    await refused.turn;
    assert.equal(h.session(refused.session).error, null, 'fixture saw an unsupported-action error');
    assert.deepEqual(decisions(refused.session), []);
    assert.equal(existsSync(join(root, scenario)), false);
  }

  const cancelled = start('provider-cancel');
  await cancelled.turn;
  assert.deepEqual(decisions(cancelled.session), ['cancelled']);
  assert.equal(existsSync(join(root, 'provider-cancel')), false);
  assert.deepEqual(broker.list(company), []);

  const disconnected = start('provider-disconnect');
  await disconnected.turn;
  assert.deepEqual(decisions(disconnected.session), ['cancelled']);
  assert.deepEqual(broker.list(company), []);

  const grantPath = join(root, 'fixture-operator.db');
  const operatorDb = new DatabaseSync(grantPath);
  try {
    const grants = new ConnectorGrants(operatorDb);
    const grantBroker = new ConnectorApprovals(10_000, grants);
    const grantHost = new Host(h, { ...hostOptions, connectorApprovals: { broker: grantBroker, github } });
    const original = start('grant-role', grantHost);
    const originalCard = await pending(original.session, grantBroker);
    assert.ok(originalCard.scopes.includes('role'));
    assert.equal(grantBroker.decide(company, originalCard.id, 'allow', 'project'), false);
    assert.equal(grantBroker.decide(company, originalCard.id, 'allow', 'role'), true);
    await original.turn;

    // New store, broker, worker and app-server instance. The original process has no pending consent to reuse.
    const reloadedDb = new DatabaseSync(grantPath);
    try {
      const reloadedGrants = new ConnectorGrants(reloadedDb);
      const incomingBroker = new ConnectorApprovals(10_000, reloadedGrants);
      const incoming = new Host(h, { ...hostOptions, connectorApprovals: { broker: incomingBroker, github } });
      const fresh = start('grant-fresh', incoming);
      await fresh.turn;
      assert.equal(existsSync(join(root, 'grant-fresh')), true);
      assert.deepEqual(decisions(fresh.session), ['allow']);
      const [grant] = reloadedGrants.list(company);
      assert.equal(reloadedGrants.revoke('another-company', grant.id), false);
      assert.equal(reloadedGrants.revoke(company, grant.id), true);
      const after = start('grant-revoked', incoming);
      const restoredPrompt = await pending(after.session, incomingBroker);
      assert.equal(incomingBroker.decide(company, restoredPrompt.id, 'deny'), true);
      await after.turn;
      assert.equal(existsSync(join(root, 'grant-revoked')), false);
    } finally {
      reloadedDb.close();
    }

    const action = originalCard.action;
    const scopeContext = { company, session: 1, role: 2, project: 3 };
    const first = grants.create(scopeContext, 'role', action, 'duplicate-first', () => {});
    const second = grants.create(scopeContext, 'role', action, 'duplicate-second', () => {});
    assert.equal(first, second, 'two pending approvals cannot create duplicate grants');
    assert.equal(grants.revoke(company, first), true);
    assert.equal(grants.admit(scopeContext, action, 'duplicate-revoked'), undefined);
    const combinations: [ConnectorScope, { session: number; role: number; project: number }, boolean][] = [
      ['session', { session: 1, role: 20, project: 30 }, true],
      ['session', { session: 2, role: 2, project: 3 }, false],
      ['role', { session: 2, role: 2, project: 30 }, true],
      ['role', { session: 2, role: 20, project: 3 }, false],
      ['project', { session: 2, role: 20, project: 3 }, true],
      ['project', { session: 2, role: 2, project: 30 }, false],
      ['company', { session: 2, role: 20, project: 30 }, true],
    ];
    for (const [scope, context, eligible] of combinations) {
      const id = grants.create({ company, session: 1, role: 2, project: 3 }, scope, action, 'fixture', () => {});
      assert.equal(grants.admit({ company, ...context }, action, 'repeat'), eligible ? id : undefined, scope);
      assert.equal(grants.admit({ company: 'another-company', ...context }, action, 'other-company'), undefined);
      assert.equal(grants.admit({ company, ...context }, {
        ...action, arguments: { ...action.arguments, head: 'ticket/different' },
      }, 'other-ref'), undefined);
      assert.equal(grants.revoke(company, id), true);
    }
    const operations = operatorDb.prepare("SELECT operation FROM connector_grant_audit WHERE approval_id='repeat' ORDER BY id").all();
    assert.equal(operations.length, 4, 'one audit row for each of the four eligible scopes');
  } finally { operatorDb.close(); }

  const shuttingDown = start('shutdown');
  const closingCard = await pending(shuttingDown.session);
  await host.stop(0, 5000);
  await shuttingDown.turn;
  assert.deepEqual(decisions(shuttingDown.session), ['cancelled']);
  assert.equal(broker.decide(company, closingCard.id, 'allow'), false);
  assert.equal(existsSync(join(root, 'shutdown')), false);
  console.log('Codex connector approvals: exact-action allow and deny, strict binding, timeout, independent turns, cancellation, disconnect, shutdown and scoped grant revocation pass.');
} finally {
  await host.stop(0, 5000).catch(() => {});
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true });
}

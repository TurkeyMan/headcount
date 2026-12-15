// Model-free App Server peer. It simulates dispatch by writing a marker to a disposable directory.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const threadId = 'fixture-thread', turnId = 'fixture-turn', itemId = 'fixture-item';
const questionId = 'mcp_tool_call_approval_' + itemId;
const policy = { granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true } };
const args = { repository_full_name: 'fixture/example', head: 'ticket/fixture', base: 'master', title: 'Fixture draft', draft: true };
let scenario, marker, threadPolicy, threadSandbox, experimentalApi, timeoutExplained = false;
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const complete = status => notify('turn/completed', { turn: { id: turnId, status } });
const request = (id, params) => send({ id, method: 'item/tool/requestUserInput', params: {
  threadId, turnId, itemId, isBlocking: true, autoResolutionMs: null,
  questions: [{ id: questionId, question: 'Allow this fixture action?', isOther: false, isSecret: false, options: [{ label: 'Allow' }, { label: 'Cancel' }] }], ...params
} });

const nonInteractive = new Set(['disabled', 'network-role-off', 'network-operator-off', 'full-access']);

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (!message.method) {
    if (String(message.id).startsWith('unsupported') || nonInteractive.has(scenario) || ['wrong-link', 'wrong-args'].includes(scenario)) {
      assert.equal(message.error?.code, -32601);
      if (message.id === 'approval') complete('completed');
      return;
    }
    assert.equal(message.id, 'approval');
    const [answer] = message.result.answers[questionId].answers;
    if (answer === 'Allow') writeFileSync(marker, JSON.stringify(args));
    else assert.equal(answer, 'Cancel');
    if (scenario === 'timeout') assert.ok(timeoutExplained, 'timeout explanation precedes cancellation');
    if (scenario !== 'shutdown') complete('completed');
    return;
  }

  let result = {};
  if (message.method === 'initialize') experimentalApi = message.params.capabilities?.experimentalApi;
  if (message.method === 'thread/start' || message.method === 'thread/resume') {
    threadPolicy = message.params.approvalPolicy;
    threadSandbox = message.params.sandbox;
    result = { thread: { id: threadId }, approvalPolicy: threadPolicy, approvalsReviewer: message.params.approvalsReviewer };
  } else if (message.method === 'turn/start') {
    scenario = message.params.input[0].text.split('\n').filter(line => line && !line.startsWith('[Host] Network access')).at(-1);
    const offline = scenario.startsWith('network-');
    const enabled = !nonInteractive.has(scenario);
    assert.equal(experimentalApi, enabled || undefined);
    assert.deepEqual(threadPolicy, enabled ? policy : 'never');
    assert.deepEqual(message.params.approvalPolicy, threadPolicy);
    assert.equal(message.params.approvalsReviewer, enabled ? 'user' : undefined);
    assert.equal(threadSandbox, scenario === 'full-access' ? 'danger-full-access' : 'workspace-write');
    if (scenario === 'full-access') {
      assert.deepEqual(message.params.sandboxPolicy, { type: 'dangerFullAccess' });
    } else {
      assert.equal(message.params.sandboxPolicy.type, 'workspaceWrite');
      assert.equal(message.params.sandboxPolicy.networkAccess, !offline);
    }
    marker = join(process.env.CODEX_APPROVAL_TEST_ROOT, scenario);
    result = { turn: { id: turnId } };
  } else if (message.method === 'turn/steer') {
    assert.equal(scenario, 'timeout');
    assert.equal(message.params.expectedTurnId, turnId);
    assert.match(message.params.input[0].text, /approval timed out/);
    timeoutExplained = true;
  } else if (message.method === 'thread/read') {
    result = { thread: { id: threadId, turns: [] } };
  }
  send({ id: message.id, result });
  if (message.method === 'turn/interrupt') { complete('interrupted'); return; }
  if (message.method !== 'turn/start') return;

  notify('turn/started', { turn: { id: turnId } });
  notify('item/started', { item: {
    type: 'mcpToolCall', id: itemId, status: 'inProgress', server: 'codex_apps', tool: 'github_create_pull_request',
    appContext: { connectorId: 'github-fixture', linkId: scenario === 'wrong-link' ? 'foreign-link' : 'fixture-link' },
    arguments: scenario === 'wrong-args' ? { ...args, head_repo: 'other' } : args,
  } });
  if (scenario === 'allow') {
    request('unsupported-turn', { turnId: 'other-turn' });
    request('unsupported-question', { questions: [{ id: 'user-question', options: [{ label: 'Allow' }] }] });
    send({ id: 'unsupported-elicitation', method: 'mcpServer/elicitation/request', params: { _meta: { codex_approval_kind: 'mcp_tool_call' } } });
  }
  request('approval');
  if (scenario === 'provider-cancel') {
    notify('serverRequest/resolved', { requestId: 'approval' });
    complete('completed');
  } else if (scenario === 'provider-disconnect') {
    process.stdout.end(() => process.exit(0));
  }
});

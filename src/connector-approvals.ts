import { randomUUID } from 'node:crypto';

import { z } from 'zod';
import type { ConnectorContext, ConnectorGrants, ConnectorScope } from './connector-grants.ts';

// Codex 0.177.3: only the MCP approval family may prompt. Shell and file approvals stay disabled.
export const MCP_APPROVAL_POLICY = { granular: {
  sandbox_approval: false,
  rules: false,
  skill_approval: false,
  request_permissions: false,
  mcp_elicitations: true,
} } as const;

const githubTool = 'github_create_pull_request';
const pullRequestArguments = z.strictObject({
  repository_full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  head: z.string().regex(/^[\w./-]+$/),
  base: z.string().regex(/^[\w./-]+$/),
  title: z.string().min(1),
  body: z.string().optional(),
  draft: z.literal(true),
});
const toolCall = z.object({
  type: z.literal('mcpToolCall'),
  status: z.literal('inProgress'),
  server: z.literal('codex_apps'),
  id: z.string().min(1),
  tool: z.literal(githubTool),
  appContext: z.object({ connectorId: z.string().min(1), linkId: z.string().min(1) }),
  arguments: pullRequestArguments,
});
const approvalPrompt = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string().min(1),
  isBlocking: z.literal(true),
  autoResolutionMs: z.null(),
  questions: z.tuple([z.object({
    id: z.string(),
    question: z.string(),
    isOther: z.literal(false),
    isSecret: z.literal(false),
    options: z.array(z.object({ label: z.string() })),
  })]),
});

export function githubPullRequestAction(item: unknown, github: ConnectorApprovalOptions['github']): ConnectorAction | undefined {
  const parsed = toolCall.safeParse(item);
  if (!parsed.success) return;
  const { appContext: { connectorId, linkId }, tool, arguments: args } = parsed.data;
  if (connectorId !== github.connectorId || linkId !== github.linkId) return;
  return { connectorId, linkId, tool, arguments: args };
}

export function connectorApprovalQuestion(params: unknown, thread: string, turn: string) {
  const parsed = approvalPrompt.safeParse(params);
  if (!parsed.success) return;
  const { itemId, questions: [question], threadId, turnId } = parsed.data;
  if (threadId !== thread || turnId !== turn || question.id !== 'mcp_tool_call_approval_' + itemId
      || !question.options.some(option => option.label === 'Allow')
      || !question.options.some(option => option.label === 'Cancel')) return;
  return { itemId, questionId: question.id, reason: question.question };
}

export type ConnectorApprovalOptions = {
  broker: ConnectorApprovals;
  github: { connectorId: string; linkId: string };
};

export type ConnectorAction = {
  connectorId: string;
  linkId: string;
  tool: string;
  arguments: z.infer<typeof pullRequestArguments>;
};

type Request = ConnectorContext & {
  agent: string;
  ticket: number | null;
  thread: string;
  turn: string;
  providerRequest: string | number;
  item: string;
  reason: string;
  action: ConnectorAction;
};
export type PendingConnectorApproval = Readonly<Request & { id: string; expiresAt: number; scopes: readonly ConnectorScope[] }>;
export type ConnectorDecision = 'allow' | 'deny';
export type ConnectorOutcome = ConnectorDecision | 'timeout' | 'cancelled' | 'audit-failed';
type Pending = {
  card: PendingConnectorApproval;
  finish: (outcome: ConnectorOutcome, scope?: ConnectorScope) => ConnectorOutcome;
  deadline: number;
};

/** Host-local decisions. Callers must pass the separate operator-authority check before listing or deciding. */
export class ConnectorApprovals {
  #pending = new Map<string, Pending>();

  #timeoutMs: number;
  #grants?: ConnectorGrants;

  constructor(timeoutMs: number, grants?: ConnectorGrants) {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
      throw new Error('Invalid connector approval timeout');
    this.#timeoutMs = timeoutMs;
    this.#grants = grants;
  }

  list(company: string): PendingConnectorApproval[] {
    return [...this.#pending.values()]
      .filter(p => p.card.company === company && performance.now() < p.deadline)
      .map(p => structuredClone(p.card));
  }

  attention(company: string) {
    return this.list(company).map(card => ({
      id: card.id, kind: 'connector-approval', status: 'open', asker: '@' + card.agent,
      ticket: card.ticket === null ? null : 'T-' + card.ticket,
      question: 'Open draft pull request in ' + card.action.arguments.repository_full_name,
      reason: card.reason, action: card.action, scopes: card.scopes,
    }));
  }

  decide(company: string, id: string, decision: ConnectorDecision, scope?: ConnectorScope): boolean {
    const pending = this.#pending.get(id);
    if (!pending || pending.card.company !== company || !['allow', 'deny'].includes(decision)) return false;
    if (scope !== undefined && (decision !== 'allow' || !pending.card.scopes.includes(scope))) return false;
    if (performance.now() >= pending.deadline) {
      pending.finish('timeout');
      return false;
    }
    return pending.finish(decision, scope) === decision;
  }

  request(input: Request, signal: AbortSignal, record: (card: PendingConnectorApproval, outcome: ConnectorOutcome, grantId?: number) => void): Promise<ConnectorOutcome> {
    if (signal.aborted) return Promise.resolve('cancelled');
    const card = {
      ...structuredClone(input), id: randomUUID(), expiresAt: Date.now() + this.#timeoutMs, scopes: this.#grants?.scopes(input) ?? [],
    };
    try {
      const grant = this.#grants?.admit(input, card.action, card.id);
      if (grant !== undefined) {
        record(card, 'allow', grant);
        return Promise.resolve('allow');
      }
    } catch { return Promise.resolve('audit-failed'); }
    const deadline = performance.now() + this.#timeoutMs;
    return new Promise(resolve => {
      const finish = (outcome: ConnectorOutcome, scope?: ConnectorScope) => {
        this.#pending.delete(card.id);
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        try {
          if (scope !== undefined && this.#grants) {
            this.#grants.create(card, scope, card.action, card.id, id => record(card, outcome, id));
          } else record(card, outcome);
        }
        catch { outcome = 'audit-failed'; }
        resolve(outcome);
        return outcome;
      };
      const cancel = () => { finish('cancelled'); };
      const timer = setTimeout(() => finish('timeout'), this.#timeoutMs);
      this.#pending.set(card.id, { card, finish, deadline });
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
}

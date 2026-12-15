import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { ConnectorApprovals } from './connector-approvals.ts';
import type { ConnectorGrants } from './connector-grants.ts';

export const CONNECTOR_APPROVAL_PATH = '/api/connector-approvals';

export type ConnectorApprovalAccess = {
  broker: ConnectorApprovals;
  grants: ConnectorGrants;
  /** Supplied by the host's operator authority. Never derive it from a Serve operator handle or a loopback address. */
  verifyCapability: (value: string) => boolean;
};

const decision = z.strictObject({
  id: z.uuid(),
  decision: z.enum(['allow', 'deny']),
  scope: z.enum(['session', 'role', 'project', 'company']).optional(),
});
const grantChange = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('revoke'), id: z.number().int().positive() }),
  z.strictObject({ operation: z.literal('expiry'), id: z.number().int().positive(), expiresAt: z.number().int().positive() }),
]);

function reply(res: ServerResponse, status: number, value: object) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
}

export async function serveConnectorApprovals(opts: {
  req: IncomingMessage; res: ServerResponse; url: URL; expectedHost: string; company: string;
  access?: ConnectorApprovalAccess; readBody: () => Promise<string>;
}) {
  const { req, res, url, expectedHost, company, access, readBody } = opts;
  if (!access) return reply(res, 404, { error: 'Connector approvals are disabled' });
  const origin = 'http://' + expectedHost;
  if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== expectedHost || url.origin !== origin
      || (req.headers.origin !== undefined && req.headers.origin !== origin)
      || (req.method === 'POST' && req.headers.origin !== origin)) {
    return reply(res, 403, { error: 'Local operator access required' });
  }
  try {
    const supplied = req.headers['x-headcount-connector-capability'];
    const capability = typeof supplied === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(supplied) ? supplied : null;
    if (!capability || !access.verifyCapability(capability)) return reply(res, 403, { error: 'Local operator capability required' });
    if (req.method === 'GET' && url.pathname === CONNECTOR_APPROVAL_PATH) {
      return reply(res, 200, { company, approvals: access.broker.attention(company), grants: access.grants.list(company) });
    }
    const pathname = url.pathname;
    if (req.method !== 'POST' || ![CONNECTOR_APPROVAL_PATH + '/decision', CONNECTOR_APPROVAL_PATH + '/grants'].includes(pathname))
      return reply(res, 404, { error: 'Not found' });
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return reply(res, 415, { error: 'Expected application/json' });
    let input: unknown;
    try { input = JSON.parse(await readBody()); }
    catch { if (!res.destroyed) reply(res, 400, { error: 'Invalid request body' }); return; }
    if (!access.verifyCapability(capability)) return reply(res, 403, { error: 'Local operator capability required' });
    if (pathname.endsWith('/decision')) {
      const parsed = decision.safeParse(input);
      if (!parsed.success) return reply(res, 400, { error: 'Invalid decision' });
      const { id, decision: answer, scope } = parsed.data;
      if (!access.broker.decide(company, id, answer, scope)) return reply(res, 409, { error: 'Decision unavailable' });
    } else {
      const parsed = grantChange.safeParse(input);
      if (!parsed.success) return reply(res, 400, { error: 'Invalid grant update' });
      const change = parsed.data;
      const changed = change.operation === 'revoke' ? access.grants.revoke(company, change.id)
        : access.grants.setExpiry(company, change.id, change.expiresAt);
      if (!changed) return reply(res, 409, { error: 'Grant update unavailable' });
    }
    reply(res, 200, { ok: true });
  } catch {
    reply(res, 500, { error: 'Connector approval operation failed' });
  }
}

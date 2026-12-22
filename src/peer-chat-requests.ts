// Hosted Codex and Gemini run MCP in another process. Leave a short-lived, session-bound request
// in the caller's own DB. Only Serve resolves the peer and commits the send.
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { now } from './db.ts';
import { HarnessError, parseId, type Harness } from './harness.ts';
import { callTool } from './tools.ts';

type Request = { id: string; session_id: number; intent: string; expires_at: string; proof: string };
const refused = 'Cross-company chat request unavailable.';

export function isPeerSend(h: Harness, name: string, args: unknown): boolean {
  if (!args || typeof args !== 'object') return false;
  if (name === 'conv_open' && 'members' in args && Array.isArray(args.members))
    return args.members.some(member => typeof member === 'string' && member.includes(':'));
  if (name !== 'conv_post' || !('conversation' in args)) return false;
  const ref = args.conversation;
  return (typeof ref === 'string' || typeof ref === 'number') && !!h.peerChats.link(parseId(ref));
}

function proof(company: string, token: string, request: Omit<Request, 'proof'>) {
  return createHmac('sha256', token)
    .update(JSON.stringify([company, request.session_id, request.id, request.expires_at, request.intent])).digest('hex');
}

export async function requestPeerSend(h: Harness, session: number, token: string, name: string, args: unknown) {
  const expires = Date.now() + 15_000;
  const request = { id: randomUUID(), session_id: session, expires_at: new Date(expires).toISOString(), intent: JSON.stringify({ name, args }) };
  h.db.run('INSERT INTO peer_chat_requests (id,session_id,expires_at,intent,proof) VALUES (?,?,?,?,?)',
    request.id, session, request.expires_at, request.intent, proof(h.context.id, token, request));
  for (;;) {
    await delay(100);
    const response = h.db.get<{ result: string | null; error: string | null }>(
      'SELECT result,error FROM peer_chat_requests WHERE id=?', request.id);
    if (response && !response.result && !response.error && Date.now() < expires) continue;
    h.db.run('DELETE FROM peer_chat_requests WHERE id=?', request.id);
    if (response?.result) return response.result;
    if (response?.error) throw new HarnessError(response.error);
    throw new HarnessError('Serve did not confirm the send. Check your conversation list before retrying.');
  }
}

export function processPeerRequests(h: Harness) {
  const { db } = h;
  const pending = db.all<{ id: string }>(`SELECT id FROM peer_chat_requests
    WHERE (result IS NULL AND error IS NULL) OR expires_at<=? ORDER BY rowid LIMIT 16`, now());
  for (const { id } of pending) {
    try {
      db.tx(() => {
        const request = db.get<Request>('SELECT * FROM peer_chat_requests WHERE id=? AND result IS NULL AND error IS NULL', id);
        if (!request || request.expires_at <= now()) {
          db.run('DELETE FROM peer_chat_requests WHERE id=? AND expires_at<=?', id, now());
          return;
        }
        const session = db.get<{ staff_id: number; token: string }>(
          "SELECT staff_id,token FROM sessions WHERE id=? AND status='running'", request.session_id);
        if (!session?.token || request.proof !== proof(h.context.id, session.token, request)) throw new HarnessError(refused);
        const { name, args } = JSON.parse(request.intent);
        if (!isPeerSend(h, name, args)) throw new HarnessError(refused);
        const result = callTool({ h, staffId: session.staff_id, sessionId: request.session_id }, name, args);
        db.run('UPDATE peer_chat_requests SET result=? WHERE id=?', result, id);
      });
    } catch (error) {
      db.run('UPDATE peer_chat_requests SET error=? WHERE id=? AND result IS NULL', error instanceof HarnessError ? error.message : refused, id);
    }
  }
}

// Immutable review packets and presentation. Generic verdicts never grant Git publication authority.
import { createHash } from 'node:crypto';
import { z } from 'zod';

const line = z.string().trim().min(1).max(160).refine(s => !/[\r\n]/.test(s), 'Use one line');
export const reviewPacketSchema = z.object({
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  branch: line.optional(),
  artifact: z.string().regex(/^V-[1-9]\d*$/).optional(),
  artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  prs: z.array(z.url().refine(s => /^https?:\/\//.test(s), 'Use HTTP(S) PR references')).max(20).default([]),
  brief: z.string().trim().max(8000).optional(),
}).strict().refine(p => !!p.commit || !!(p.artifact && p.artifact_sha256) || p.prs.length > 0, 'Provide PR link(s), or for work with no PR an exact commit or artifact ID plus SHA-256')
  .refine(p => !!p.artifact === !!p.artifact_sha256, 'Artifact ID and SHA-256 must be supplied together');
/** T-243: the head each PR had when the harness read it at request time. Never supplied by the author. */
export type PinnedHead = { pr: string; head: string };
export const reviewFindingSchema = z.object({
  priority: z.enum(['P1', 'P2', 'P3']), location: line, change: z.string().trim().min(1).max(2000),
}).strict();
export const reviewVerdictSchema = z.object({
  verdict: z.enum(['pass', 'changes_requested']), summary: line,
  findings: z.array(reviewFindingSchema).max(100), report: z.string().trim().min(1).max(64000),
}).strict().refine(v => v.verdict !== 'changes_requested' || v.findings.length > 0, 'Changes requested needs actionable findings')
  .refine(v => v.verdict !== 'pass' || v.findings.every(f => f.priority === 'P3'), 'PASS cannot contain blocking P1/P2 findings');
export type ReviewPacket = z.infer<typeof reviewPacketSchema>;
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;
export type ReviewRound = {
  request_event_id: number; ticket_id: number; round: number; requester_id: number; reviewer_id: number; item_id: number;
  source_id: string; packet_json: string; result_json: string | null; result_event_id: number | null; created_at: string; submitted_at: string | null;
  superseded_at: string | null;
};
export function packetIdentity(packet: ReviewPacket, heads?: PinnedHead[]) {
  // Explicit field order makes object-key ordering irrelevant to retry identity. Absent fields drop out of the JSON,
  // so packets written before T-243 keep their source IDs.
  const p = reviewPacketSchema.parse(packet);
  const canonical = { commit: p.commit, branch: p.branch, artifact: p.artifact, artifact_sha256: p.artifact_sha256, prs: p.prs,
    heads: heads?.length ? heads.map(h => ({ pr: h.pr, head: h.head })) : undefined, brief: p.brief || undefined };
  return { json: JSON.stringify(canonical), id: createHash('sha256').update(JSON.stringify(canonical)).digest('hex') };
}
export const reviewReportLink = (ticket: number, round: number) => `/api/tickets/${ticket}/reviews/${round}/report`;
export function reviewResultText(ticket: number, round: number, result: ReviewVerdict): string {
  const out = [`T-${ticket} review round ${round}: ${result.verdict === 'pass' ? 'PASS' : 'CHANGES REQUESTED'} — ${result.summary}`];
  let n = 0;
  for (const priority of ['P1', 'P2', 'P3'] as const) {
    const findings = result.findings.filter(f => f.priority === priority);
    if (!findings.length) continue;
    out.push('', priority, '');
    for (const f of findings) out.push(`${++n}. [ ] ${f.location} — ${f.change.replace(/\r?\n/g, '\n   ')}`);
  }
  out.push('', `[Full report](${reviewReportLink(ticket, round)}) (review_get ticket=T-${ticket} round=${round})`);
  return out.join('\n');
}

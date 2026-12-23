// Immutable review packets and presentation. Generic verdicts never grant Git publication authority.
import { createHash } from 'node:crypto';
import { z } from 'zod';

const line = z.string().trim().min(1).max(160).refine(s => !/[\r\n]/.test(s), 'Use one line');
const storedPacketSchema = z.object({
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  branch: line.optional(),
  artifact: z.string().regex(/^V-[1-9]\d*$/).optional(),
  artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  prs: z.array(z.url().refine(s => /^https?:\/\//.test(s), 'Use HTTP(S) PR references')).max(20).default([]),
  brief: z.string().trim().max(8000).optional(),
}).strict().refine(p => !!p.commit || !!(p.artifact && p.artifact_sha256) || p.prs.length > 0, 'Provide PR link(s), or for work with no PR an exact commit or artifact ID plus SHA-256')
  .refine(p => !!p.artifact === !!p.artifact_sha256, 'Artifact ID and SHA-256 must be supplied together');

// Keep historical mixed packets valid for source identity. Only new PR requests must use links alone.
export const reviewPacketSchema = storedPacketSchema.refine(
  p => !p.prs.length || !(p.commit || p.branch || p.artifact || p.artifact_sha256),
  'For PR review, send only packet.prs. The harness pins each head. Omit commit, branch, artifact and artifact_sha256.',
);
/** T-243: the head each PR had when the harness read it at request time. Never supplied by the author. */
export type PinnedHead = { pr: string; head: string };
export const reviewFindingSchema = z.object({
  priority: z.enum(['P1', 'P2', 'P3']), location: line, change: z.string().trim().min(1).max(2000),
}).strict();
/** A configurable review criterion. Reviewers answer each criterion by id. */
export const reviewCriterionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Criterion id: lowercase letters, digits and hyphens (max 40)'),
  text: z.string().trim().min(1).max(1000),
}).strict();
export const reviewCriteriaSchema = z.array(reviewCriterionSchema).max(30)
  .refine(list => new Set(list.map(c => c.id)).size === list.length, 'Criterion ids must be unique within the list');
export type ReviewCriterion = z.infer<typeof reviewCriterionSchema>;
/** A round's snapshot: company ids are bare, project ids use `<project>:<id>`, and role ids use `role:<role>:<id>`. */
export type RoundCriterion = ReviewCriterion & { scope: string };
export const reviewCriterionAnswerSchema = z.object({
  // No length cap of its own: project slugs are unbounded, so a qualified `<project>:<id>` can be long. The round's
  // snapshot is the authority; submitReview refuses any id not in it.
  id: z.string().trim().min(1), met: z.boolean(), note: z.string().trim().max(2000).optional(),
}).strict();
export const reviewVerdictSchema = z.object({
  verdict: z.enum(['pass', 'changes_requested']), summary: line,
  findings: z.array(reviewFindingSchema).max(100), report: z.string().trim().min(1).max(64000),
  criteria: z.array(reviewCriterionAnswerSchema).max(100).default([]),
}).strict().refine(v => v.verdict !== 'changes_requested' || v.findings.length > 0 || v.criteria.some(c => !c.met), 'Changes requested needs actionable findings or an unmet criterion')
  .refine(v => v.verdict !== 'pass' || v.findings.every(f => f.priority === 'P3'), 'PASS cannot contain blocking P1/P2 findings')
  .refine(v => v.verdict !== 'pass' || v.criteria.every(c => c.met), 'PASS requires every review criterion met; an unmet criterion counts as a P2 finding')
  .refine(v => v.criteria.every(c => c.met || !!c.note), 'Give a note saying what must change for each unmet criterion');
export type ReviewPacket = z.infer<typeof reviewPacketSchema>;
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;
export type ReviewVerdictInput = z.input<typeof reviewVerdictSchema>;
export type ReviewRound = {
  request_event_id: number; ticket_id: number; round: number; requester_id: number; reviewer_id: number; item_id: number;
  source_id: string; packet_json: string; result_json: string | null; result_event_id: number | null; created_at: string; submitted_at: string | null;
  superseded_at: string | null; criteria_json?: string | null;
};
export const roundCriteria = (r: Pick<ReviewRound, 'criteria_json'>): RoundCriterion[] => r.criteria_json ? JSON.parse(r.criteria_json) : [];
type ScopedCriteria = { slug: string; criteria: ReviewCriterion[] };
/** The round's criteria snapshot in company, project, role order. */
export function snapshotCriteria(company: ReviewCriterion[], project?: ScopedCriteria, role?: ScopedCriteria): RoundCriterion[] {
  const snapshot = company.map(c => ({ ...c, scope: 'company' }));
  if (project) snapshot.push(...project.criteria.map(c => ({ ...c, id: `${project.slug}:${c.id}`, scope: `project ${project.slug}` })));
  if (role) snapshot.push(...role.criteria.map(c => ({ ...c, id: `role:${role.slug}:${c.id}`, scope: `role ${role.slug}` })));
  return snapshot;
}
/** Every snapshot criterion answered exactly once, and nothing else. Returns the problem, or undefined. */
export function criteriaProblem(snapshot: RoundCriterion[], answers: ReviewVerdict['criteria']): string | undefined {
  const want = new Set(snapshot.map(c => c.id)), seen = new Set<string>();
  const unknown = answers.filter(a => !want.has(a.id)).map(a => a.id);
  const dup = answers.filter(a => seen.has(a.id) || !seen.add(a.id)).map(a => a.id);
  const missing = snapshot.filter(c => !seen.has(c.id)).map(c => c.id);
  const parts = [missing.length && `unanswered: ${missing.join(', ')}`, unknown.length && `not in this round: ${unknown.join(', ')}`,
    dup.length && `answered twice: ${dup.join(', ')}`].filter(Boolean);
  if (parts.length) return `This round's review criteria must each be answered once by id (${parts.join('; ')}). review_get lists them.`;
}
/** The checklist rendered into the round prompt; empty when the round has none. */
export function criteriaChecklist(snapshot: RoundCriterion[]): string {
  if (!snapshot.length) return '';
  return snapshot.map((c, i) => `${i + 1}. [ ] \`${c.id}\` (${c.scope}): ${c.text.replace(/\r?\n/g, '\n   ')}`).join('\n');
}
export function packetIdentity(packet: ReviewPacket, heads?: PinnedHead[]) {
  // Explicit field order makes object-key ordering irrelevant to retry identity. Absent fields drop out of the JSON,
  // so packets written before T-243 keep their source IDs.
  const p = storedPacketSchema.parse(packet);
  const canonical = { commit: p.commit, branch: p.branch, artifact: p.artifact, artifact_sha256: p.artifact_sha256, prs: p.prs,
    heads: heads?.length ? heads.map(h => ({ pr: h.pr, head: h.head })) : undefined, brief: p.brief || undefined };
  return { json: JSON.stringify(canonical), id: createHash('sha256').update(JSON.stringify(canonical)).digest('hex') };
}
export const reviewReportLink = (ticket: number, round: number) => `/api/tickets/${ticket}/reviews/${round}/report`;
export function reviewResultText(ticket: number, round: number, result: ReviewVerdict, criteria: RoundCriterion[] = []): string {
  const out = [`T-${ticket} review round ${round}: ${result.verdict === 'pass' ? 'PASS' : 'CHANGES REQUESTED'} — ${result.summary}`];
  const answers = result.criteria ?? [];
  if (criteria.length) {
    out.push('', `Review criteria (${answers.filter(a => a.met).length}/${criteria.length} met)`, '');
    for (const c of criteria) {
      const a = answers.find(x => x.id === c.id);
      out.push(`- [${a?.met ? 'x' : ' '}] ${c.id}${a?.note ? ` — ${a.note.replace(/\r?\n/g, '\n  ')}` : ''}`);
    }
  }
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

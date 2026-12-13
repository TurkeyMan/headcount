// D-103: data formats only. No executor, filesystem, network or host dependency.
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const positive = z.number().int().positive().safe();
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().max(4000).refine(s => !/[\x00-\x1f\x7f]/.test(s));
export const requestKey = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const evidence = z.array(z.string().max(200)).max(100);
export const tokenSchema = z.object({ id: positive, hash: digest }).strict();
export const artifactTokenSchema = tokenSchema.extend({ version: positive }).strict();
export const codeRefTokenSchema = z.object({ id: positive, version: positive }).strict();
export const unitTokenSchema = z.object({ request_event_id: positive, source_id: digest, result_event_id: positive.nullable(), superseded_at: z.string().nullable() }).strict();
export const identitySchema = z.object({ path: text.optional(), ref: text.optional(), root: text.optional(), git_dir: text.optional(), common_dir: text.optional(), resource_id: text.optional() })
  .strict().refine(v => Object.values(v).some(Boolean), 'Provide a declared identity');
export const artifactInputSchema = z.object({ request_key: requestKey, predecessor: artifactTokenSchema.nullable(),
  state: z.enum(['declared', 'operator_attested_metadata', 'withdrawn']),
  kind: z.enum(['repository', 'local_ref', 'helper', 'temporary', 'session_home', 'process']),
  identity: identitySchema, evidence_refs: evidence, reason: text }).strict();
export const planInputSchema = z.object({ request_key: requestKey, predecessor: tokenSchema.nullable(),
  disposition: z.enum(['proposal', 'withdrawal']), units: z.array(unitTokenSchema).max(100),
  artifacts: z.array(artifactTokenSchema).max(500), code_refs: z.array(codeRefTokenSchema).max(500),
  considered_actions: z.array(z.enum(['ownership_review', 'retention_review', 'merge_evidence_review', 'hold_review', 'proposed_cleanup_review'])).max(5),
  evidence_refs: evidence, reason: text }).strict();
export const stepInputSchema = z.object({ request_key: requestKey, plan: tokenSchema, artifact: artifactTokenSchema,
  step_name: z.enum(['ownership_review', 'retention_review', 'merge_evidence_review', 'hold_review', 'proposed_cleanup_review']),
  previous: z.object({ attempt_no: positive, hash: digest }).strict().nullable(),
  classification: z.enum(['simulated', 'blocked', 'note']), evidence_refs: evidence, reason: text }).strict();
export type ArtifactInput = z.infer<typeof artifactInputSchema>;
export type PlanInput = z.infer<typeof planInputSchema>;
export type StepInput = z.infer<typeof stepInputSchema>;
const common = { company: z.string().min(1).max(128), ticket: positive, actor: positive, request_key: requestKey,
  format_version: z.literal(1), mode: z.literal('metadata'), execution_authority: z.literal('none') };
const recordFields = { id: positive, company_id: common.company, ticket_id: positive, mode: z.literal('metadata'), execution_authority: z.literal('none'),
  canonical_json: z.string().max(1024 * 1024), hash: digest, request_key: requestKey, request_hash: digest,
  recorded_by: positive, recorded_at: z.string(), metadata_event_id: positive };
export const artifactRecordSchema = z.object({ ...recordFields, series_root_id: positive.nullable(), predecessor_id: positive.nullable(), version: positive,
  state: artifactInputSchema.shape.state, kind: artifactInputSchema.shape.kind }).strict();
export type ArtifactRecord = z.infer<typeof artifactRecordSchema>;
const refRecord = z.object({ id: positive, ticket_id: positive, version: positive, repo_url: z.string().nullable(), local_path: z.string().nullable(), branch: z.string().nullable(),
  base_ref: z.string().nullable(), pr_url: z.string().nullable(), title: z.string().nullable(), added_by: positive, updated_by: positive, added_at: z.string(), updated_at: z.string() }).strict();
const reviewRecord = z.object({ request_event_id: positive, ticket_id: positive, round: positive, requester_id: positive, reviewer_id: positive, item_id: positive,
  source_id: digest, packet_json: z.string(), result_json: z.string().nullable(), result_event_id: positive.nullable(), created_at: z.string(), submitted_at: z.string().nullable(), superseded_at: z.string().nullable() }).strict();
const artifactEnvelope = z.object({ ...common, kind: z.literal('artifact'), payload: artifactInputSchema.omit({ request_key: true, predecessor: true }).extend({
  predecessor_id: positive.nullable(), series_root_id: positive.nullable(), version: positive }).strict() }).strict();
const planEnvelope = z.object({ ...common, kind: z.literal('plan'), payload: z.object({ disposition: planInputSchema.shape.disposition, prior_plan_id: positive.nullable(),
  coverage: z.literal('declared_required_set'), completeness: z.literal('unverified'), units: z.array(reviewRecord).max(100), artifacts: z.array(artifactRecordSchema).max(500),
  code_refs: z.array(refRecord).max(500), considered_actions: planInputSchema.shape.considered_actions, evidence_refs: evidence, reason: text }).strict() }).strict();
const stepEnvelope = z.object({ ...common, kind: z.literal('step'), payload: stepInputSchema.omit({ request_key: true, plan: true, artifact: true, previous: true })
  .extend({ plan_id: positive, plan_hash: digest, artifact_version_id: positive, artifact_hash: digest, attempt_no: positive }).strict() }).strict();
export const envelopeSchema = z.discriminatedUnion('kind', [artifactEnvelope, planEnvelope, stepEnvelope]);
export type MetadataEnvelope = z.infer<typeof envelopeSchema>;
export function canonicalJson(value: unknown): string {
  function order(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(order);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, x]) => [k, order(x)]));
    if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) throw new Error('Invalid metadata value');
    return v;
  }
  return JSON.stringify(order(value));
}
export const hashValue = (domain: string, value: unknown) => createHash('sha256').update(`headcount.finalisation.metadata.${domain}.v1\0`).update(canonicalJson(value)).digest('hex');
function sortedUnique(values: number[]) { return values.every((id, i) => i === 0 || values[i - 1]! < id); }
function sortedStrings(values: string[]) { return values.every((s, i) => i === 0 || values[i - 1]! < s); }
/** SQLite CHECK function: exact canonical bytes, schema, identity and domain hash. */
export function validateMetadataHash(kind: string, json: string): string {
  if (Buffer.byteLength(json) > (kind === 'artifact' ? 64 * 1024 : kind === 'step' ? 16 * 1024 : 1024 * 1024)) throw Error('Metadata exceeds size limit');
  const value = envelopeSchema.parse(JSON.parse(json));
  if (value.kind !== kind || canonicalJson(value) !== json) throw Error('Noncanonical metadata');
  if (!sortedStrings(value.payload.evidence_refs)) throw Error('Noncanonical evidence set');
  if (value.kind === 'plan') {
    const p = value.payload;
    if (!sortedUnique(p.units.map(u => u.request_event_id)) || !sortedUnique(p.artifacts.map(a => a.id)) || !sortedUnique(p.code_refs.map(r => r.id))
      || !sortedStrings(p.considered_actions)) throw Error('Noncanonical snapshot sets');
    if (p.units.some(u => u.ticket_id !== value.ticket) || p.code_refs.some(r => r.ticket_id !== value.ticket)
      || p.artifacts.some(a => a.ticket_id !== value.ticket || a.company_id !== value.company || validateMetadataHash('artifact', a.canonical_json) !== a.hash)) throw Error('Cross-boundary snapshot');
  }
  return hashValue(kind, value);
}

// D-103 metadata service. No filesystem, process, provider or executor imports.
import { HarnessError, type Harness } from './harness.ts';
import { artifactInputSchema, planInputSchema, stepInputSchema, canonicalJson, hashValue, validateMetadataHash,
  type MetadataEnvelope, type ArtifactRecord } from './finalisation-metadata-format.ts';
import { snapshotFresh } from './finalisation-metadata-schema.ts';

type Kind = 'artifact' | 'plan' | 'step';
type Row = { id: number; company_id: string; ticket_id: number; canonical_json: string; hash: string; request_key: string; request_hash: string;
  recorded_by: number; recorded_at: string; metadata_event_id: number; [key: string]: string | number | null };
const table = (kind: Kind) => kind === 'artifact' ? 'finalisation_artifacts' : kind === 'plan' ? 'finalisation_plans' : 'finalisation_steps';
const fail = (s: string): never => { throw new HarnessError(s); };
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function authorize(h: Harness, by: number, ticket: number, operator = false) {
  const staff = h.staff(by), t = h.ticket(ticket);
  if (staff.status !== 'active' || (operator ? !h.canManage(staff) : by !== t.assignee_id && by !== t.owner_id && !h.canManage(staff)))
    fail('Not authorized to record this finalisation metadata.');
}
function refs(h: Harness, ticket: number, values: string[]): string[] {
  return [...new Set(values.map(ref => {
    const [kind, id] = h.resolveRef(ref);
    if (kind === 'ticket' && id !== ticket) fail('Cross-ticket evidence reference.');
    if (kind === 'vault' || kind === 'session') {
      // Numeric V/S pointers are not existence-checked by Harness.resolveRef.
      // Query only this Harness's owning-company database, never another home.
      const target = h.db.get<{ ticket_id: number | null }>(`SELECT ticket_id FROM ${kind === 'vault' ? 'vault' : 'sessions'} WHERE id=?`, id)
        ?? fail(`Missing ${kind} evidence in the owning company.`);
      if (target.ticket_id != null && target.ticket_id !== ticket) fail(`Cross-ticket ${kind} evidence.`);
    }
    return h.refString([kind, id]);
  }))].sort();
}
function unique<T>(values: T[], key: (v: T) => number): T[] {
  const set = new Map<number, T>();
  for (const value of values) {
    const before = set.get(key(value));
    if (before && !same(before, value)) fail('Contradictory duplicate metadata IDs.');
    set.set(key(value), value);
  }
  return [...set.values()].sort((a, b) => key(a) - key(b));
}
function row(h: Harness, kind: Kind, ticket: number, id: number): Row {
  return h.db.get<Row>(`SELECT * FROM ${table(kind)} WHERE company_id=? AND ticket_id=? AND id=?`, h.context.id, ticket, id)
    ?? fail('Metadata reference is missing or belongs to another company/ticket.');
}
function retry(h: Harness, kind: Kind, ticket: number, by: number, key: string, requestHash: string): Row | undefined {
  const old = h.db.get<Row>(`SELECT * FROM ${table(kind)} WHERE company_id=? AND request_key=?`, h.context.id, key);
  if (old && (old.ticket_id !== ticket || old.recorded_by !== by || old.request_hash !== requestHash)) fail('Conflicting metadata request key.');
  return old;
}
function envelope(h: Harness, by: number, ticket: number, kind: Kind, key: string, payload: unknown): MetadataEnvelope {
  return { company: h.context.id, ticket, actor: by, kind, request_key: key, format_version: 1, mode: 'metadata', execution_authority: 'none', payload } as MetadataEnvelope;
}
function save(h: Harness, kind: Kind, value: MetadataEnvelope, requestHash: string, columns: Record<string, string | number | null>): Row {
  const json = canonicalJson(value), hash = validateMetadataHash(kind, json);
  const event = h.emit({ type: `finalisation.metadata.${kind}`, entity: ['ticket', value.ticket], actor: value.actor,
    summary: `T-${value.ticket}: ${kind} metadata recorded (no execution authority)`,
    payload: { company: value.company, hash, request_key: value.request_key, mode: 'metadata', execution_authority: 'none' } });
  const at = h.db.get<{ created_at: string }>('SELECT created_at FROM events WHERE id=?', event)!.created_at;
  const data = { company_id: value.company, ticket_id: value.ticket, canonical_json: json, hash, request_key: value.request_key, request_hash: requestHash,
    recorded_by: value.actor, recorded_at: at, metadata_event_id: event, ...columns };
  const fields = Object.keys(data);
  const id = h.db.insert(`INSERT INTO ${table(kind)} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`, ...Object.values(data));
  return row(h, kind, value.ticket, id);
}
function planFresh(h: Harness, p: Row): boolean {
  return !!h.db.get(`SELECT 1 FROM finalisation_plans p WHERE p.id=? AND p.company_id=? AND p.ticket_id=? AND (${snapshotFresh('p.canonical_json','p.ticket_id','p.company_id')})`,
    p.id, h.context.id, p.ticket_id);
}
function view(h: Harness, kind: Kind, r: Row) {
  if (kind === 'step') {
    const p = row(h, 'plan', r.ticket_id, Number(r.plan_id));
    const planCurrent = p.disposition === 'proposal' && planFresh(h, p)
      && !h.db.get('SELECT 1 FROM finalisation_plans WHERE prior_plan_id=?', p.id);
    return { ...r, mode: 'metadata', execution_authority: 'none', finalised: false, current: false, status: 'historical_metadata', plan_current: planCurrent,
      meaning: 'An immutable simulated/blocked/informational observation, never an execution outcome.' };
  }
  const superseded = !!h.db.get(`SELECT 1 FROM ${table(kind)} WHERE ${kind === 'artifact' ? 'predecessor_id' : 'prior_plan_id'}=?`, r.id);
  const fresh = kind !== 'plan' || planFresh(h, r);
  return { ...r, mode: 'metadata', execution_authority: 'none', finalised: false, current: !superseded && fresh && r.state !== 'withdrawn' && r.disposition !== 'withdrawal',
    status: superseded ? 'superseded' : !fresh ? 'stale' : r.state === 'withdrawn' || r.disposition === 'withdrawal' ? 'withdrawn' : 'needs_evidence',
    meaning: 'Retained metadata only; physical ownership, complete coverage and execution permission are unverified.' };
}

export function recordFinalisationArtifact(h: Harness, by: number, ticket: number, input: unknown) {
  const a = artifactInputSchema.parse(input);
  return h.db.tx(() => {
    authorize(h, by, ticket, a.state === 'operator_attested_metadata');
    if (!a.reason.trim()) fail('Give a metadata assertion reason.');
    a.evidence_refs = refs(h, ticket, a.evidence_refs);
    const requestHash = hashValue('artifact-request', { company: h.context.id, ticket, actor: by, input: a });
    const old = retry(h, 'artifact', ticket, by, a.request_key, requestHash);
    if (old) return view(h, 'artifact', old);
    let previous: Row | undefined;
    if (a.predecessor) {
      previous = row(h, 'artifact', ticket, a.predecessor.id);
      if (previous.hash !== a.predecessor.hash || previous.version !== a.predecessor.version || previous.state === 'withdrawn'
        || previous.kind !== a.kind || h.db.get('SELECT 1 FROM finalisation_artifacts WHERE predecessor_id=?', previous.id)) fail('Artifact CAS conflict.');
    } else if (a.state === 'withdrawn') fail('Cannot withdraw an unknown artifact.');
    const payload = { ...a, predecessor_id: previous?.id ?? null, series_root_id: previous ? Number(previous.series_root_id ?? previous.id) : null,
      version: previous ? Number(previous.version) + 1 : 1 };
    const { request_key: key, predecessor: _predecessor, ...body } = payload;
    const saved = save(h, 'artifact', envelope(h, by, ticket, 'artifact', key, body), requestHash,
      { predecessor_id: body.predecessor_id, series_root_id: body.series_root_id, version: body.version, state: body.state, kind: body.kind });
    return view(h, 'artifact', saved);
  });
}

export function recordFinalisationPlan(h: Harness, by: number, ticket: number, input: unknown) {
  const a = planInputSchema.parse(input);
  return h.db.tx(() => {
    authorize(h, by, ticket);
    if (!a.reason.trim()) fail('Give a proposal reason.');
    a.units = unique(a.units, u => u.request_event_id); a.artifacts = unique(a.artifacts, r => r.id); a.code_refs = unique(a.code_refs, r => r.id);
    a.considered_actions = [...new Set(a.considered_actions)].sort(); a.evidence_refs = refs(h, ticket, a.evidence_refs);
    const requestHash = hashValue('plan-request', { company: h.context.id, ticket, actor: by, input: a });
    const old = retry(h, 'plan', ticket, by, a.request_key, requestHash);
    if (old) return view(h, 'plan', old);
    const leaf = h.db.get<Row>(`SELECT p.* FROM finalisation_plans p WHERE company_id=? AND ticket_id=? AND NOT EXISTS(SELECT 1 FROM finalisation_plans c WHERE c.prior_plan_id=p.id)`, h.context.id, ticket);
    if (a.predecessor ? !leaf || leaf.id !== a.predecessor.id || leaf.hash !== a.predecessor.hash : !!leaf) fail('Plan CAS conflict.');
    const units = a.units.map(token => {
      // Explicit columns: the D-103 unit format is fixed, so later review_rounds columns (T-245 criteria_json) stay out of it.
      const r = h.db.get<any>(`SELECT request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,result_json,
        result_event_id,created_at,submitted_at,superseded_at FROM review_rounds WHERE request_event_id=? AND ticket_id=?`, token.request_event_id, ticket);
      if (!r || token.source_id !== r.source_id || token.result_event_id !== r.result_event_id || token.superseded_at !== r.superseded_at) fail('Review source CAS conflict.');
      return r;
    });
    const artifacts = a.artifacts.map(token => {
      const r = row(h, 'artifact', ticket, token.id) as ArtifactRecord;
      if (r.hash !== token.hash || r.version !== token.version || r.state === 'withdrawn'
        || h.db.get('SELECT 1 FROM finalisation_artifacts WHERE predecessor_id=?', r.id)) fail('Artifact snapshot CAS conflict.');
      return r;
    });
    const codeRefs = h.codeRefs(ticket);
    if (!same(codeRefs.map(r => ({ id: r.id, version: r.version })), a.code_refs)) fail('Full code-reference set CAS conflict.');
    const payload = { disposition: a.disposition, prior_plan_id: leaf?.id ?? null, coverage: 'declared_required_set', completeness: 'unverified',
      units, artifacts, code_refs: codeRefs, considered_actions: a.considered_actions, evidence_refs: a.evidence_refs, reason: a.reason };
    const saved = save(h, 'plan', envelope(h, by, ticket, 'plan', a.request_key, payload), requestHash,
      { prior_plan_id: payload.prior_plan_id, disposition: a.disposition });
    return view(h, 'plan', saved);
  });
}

export function recordFinalisationObservation(h: Harness, by: number, ticket: number, input: unknown) {
  const a = stepInputSchema.parse(input);
  return h.db.tx(() => {
    authorize(h, by, ticket);
    if (!a.reason.trim()) fail('Give an observation reason.');
    a.evidence_refs = refs(h, ticket, a.evidence_refs);
    const requestHash = hashValue('step-request', { company: h.context.id, ticket, actor: by, input: a });
    const old = retry(h, 'step', ticket, by, a.request_key, requestHash);
    if (old) return view(h, 'step', old);
    const p = row(h, 'plan', ticket, a.plan.id), artifact = row(h, 'artifact', ticket, a.artifact.id);
    if (p.hash !== a.plan.hash || artifact.hash !== a.artifact.hash || artifact.version !== a.artifact.version) fail('Observation identity conflict.');
    if (!planFresh(h, p) || p.disposition !== 'proposal' || h.db.get('SELECT 1 FROM finalisation_plans WHERE prior_plan_id=?', p.id)) fail('Proposal is stale or superseded.');
    const last = h.db.get<Row>(`SELECT * FROM finalisation_steps WHERE company_id=? AND ticket_id=? AND plan_id=? AND artifact_version_id=? AND step_name=? ORDER BY attempt_no DESC LIMIT 1`,
      h.context.id, ticket, p.id, artifact.id, a.step_name);
    if (a.previous ? !last || last.hash !== a.previous.hash || last.attempt_no !== a.previous.attempt_no : !!last) fail('Observation attempt CAS conflict.');
    const payload = { plan_id: p.id, plan_hash: p.hash, artifact_version_id: artifact.id, artifact_hash: artifact.hash, step_name: a.step_name,
      attempt_no: last ? Number(last.attempt_no) + 1 : 1, classification: a.classification, evidence_refs: a.evidence_refs, reason: a.reason };
    const saved = save(h, 'step', envelope(h, by, ticket, 'step', a.request_key, payload), requestHash,
      { plan_id: p.id, artifact_version_id: artifact.id, step_name: a.step_name, attempt_no: payload.attempt_no, classification: a.classification });
    return view(h, 'step', saved);
  });
}

export function readFinalisationMetadata(h: Harness, ticket: number, kind: Kind | 'all', id?: number) {
  h.ticket(ticket);
  if (!['artifact', 'plan', 'step', 'all'].includes(kind)) fail('Unknown metadata kind.');
  if (id !== undefined) {
    if (kind === 'all') throw new HarnessError('Choose a metadata kind for a record ID.');
    return view(h, kind, row(h, kind, ticket, id));
  }
  const result: Record<string, unknown> = { mode: 'metadata', execution_authority: 'none', finalised: false, limit_per_kind: 100 };
  for (const k of (kind === 'all' ? ['artifact','plan','step'] : [kind]) as Kind[]) {
    result[k] = h.db.all<Row>(`SELECT * FROM ${table(k)} WHERE company_id=? AND ticket_id=? ORDER BY id DESC LIMIT 100`, h.context.id, ticket).map(r => view(h, k, r));
  }
  return result;
}

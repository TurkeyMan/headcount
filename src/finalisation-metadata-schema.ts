// Additive D-103 metadata schema. No executable states or mutable history.
const common = `
 id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
 mode TEXT NOT NULL DEFAULT 'metadata' CHECK(mode='metadata'),
 execution_authority TEXT NOT NULL DEFAULT 'none' CHECK(execution_authority='none'),
 canonical_json TEXT NOT NULL, hash TEXT NOT NULL, request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^a-f0-9]*'),
 recorded_by INTEGER NOT NULL REFERENCES staff(id), recorded_at TEXT NOT NULL,
 metadata_event_id INTEGER NOT NULL UNIQUE REFERENCES events(id)`;
const sharedConstraints = 'UNIQUE(company_id,ticket_id,id), UNIQUE(company_id,request_key)';
const artifactColumns = ['id','company_id','ticket_id','mode','execution_authority','canonical_json','hash','request_key','request_hash','recorded_by','recorded_at','metadata_event_id','series_root_id','predecessor_id','version','state','kind'];
const reviewColumns = ['request_event_id','ticket_id','round','requester_id','reviewer_id','item_id','source_id','packet_json','result_json','result_event_id','created_at','submitted_at','superseded_at'];
const refColumns = ['id','ticket_id','version','repo_url','local_path','branch','base_ref','pr_url','title','added_by','added_at','updated_by','updated_at'];
const matches = (columns: string[], row: string) => columns.map(k => `json_extract(e.value,'$.${k}') IS ${row}.${k}`).join(' AND ');
export function snapshotFresh(json: string, ticket: string, company: string): string {
  return `NOT EXISTS (SELECT 1 FROM json_each(${json},'$.payload.artifacts') e WHERE NOT EXISTS (
    SELECT 1 FROM finalisation_artifacts a WHERE ${matches(artifactColumns,'a')} AND a.company_id=${company} AND a.ticket_id=${ticket}
      AND a.state<>'withdrawn' AND NOT EXISTS(SELECT 1 FROM finalisation_artifacts c WHERE c.predecessor_id=a.id)))
  AND NOT EXISTS (SELECT 1 FROM json_each(${json},'$.payload.units') e WHERE NOT EXISTS (
    SELECT 1 FROM review_rounds r WHERE ${matches(reviewColumns,'r')} AND r.ticket_id=${ticket}))
  AND (SELECT COUNT(*) FROM ticket_code_refs WHERE ticket_id=${ticket})=json_array_length(${json},'$.payload.code_refs')
  AND NOT EXISTS (SELECT 1 FROM json_each(${json},'$.payload.code_refs') e WHERE NOT EXISTS (
    SELECT 1 FROM ticket_code_refs r WHERE ${matches(refColumns,'r')} AND r.ticket_id=${ticket}))`;
}
const tables = `
CREATE TABLE IF NOT EXISTS finalisation_artifacts (${common},
 series_root_id INTEGER, predecessor_id INTEGER UNIQUE, version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(state IN ('declared','operator_attested_metadata','withdrawn')),
 kind TEXT NOT NULL CHECK(kind IN ('repository','local_ref','helper','temporary','session_home','process')),
 ${sharedConstraints},
 CHECK(hash=finalisation_hash_v1('artifact',canonical_json)),
 CHECK((version=1 AND predecessor_id IS NULL AND series_root_id IS NULL) OR (version>1 AND predecessor_id IS NOT NULL AND series_root_id IS NOT NULL)),
 CHECK(predecessor_id IS NULL OR predecessor_id<id), CHECK(series_root_id IS NULL OR series_root_id<id),
 FOREIGN KEY(company_id,ticket_id,predecessor_id) REFERENCES finalisation_artifacts(company_id,ticket_id,id),
 FOREIGN KEY(company_id,ticket_id,series_root_id) REFERENCES finalisation_artifacts(company_id,ticket_id,id));
CREATE TABLE IF NOT EXISTS finalisation_plans (${common}, prior_plan_id INTEGER UNIQUE,
 disposition TEXT NOT NULL CHECK(disposition IN ('proposal','withdrawal')),
 ${sharedConstraints},
 CHECK(hash=finalisation_hash_v1('plan',canonical_json)), CHECK(prior_plan_id IS NULL OR prior_plan_id<id),
 FOREIGN KEY(company_id,ticket_id,prior_plan_id) REFERENCES finalisation_plans(company_id,ticket_id,id));
CREATE UNIQUE INDEX IF NOT EXISTS finalisation_plan_root ON finalisation_plans(company_id,ticket_id) WHERE prior_plan_id IS NULL;
CREATE TABLE IF NOT EXISTS finalisation_steps (${common}, plan_id INTEGER NOT NULL, artifact_version_id INTEGER NOT NULL,
 step_name TEXT NOT NULL CHECK(step_name IN ('ownership_review','retention_review','merge_evidence_review','hold_review','proposed_cleanup_review')),
 attempt_no INTEGER NOT NULL CHECK(attempt_no>0), classification TEXT NOT NULL CHECK(classification IN ('simulated','blocked','note')),
 ${sharedConstraints},
 CHECK(hash=finalisation_hash_v1('step',canonical_json)),
 UNIQUE(company_id,ticket_id,plan_id,artifact_version_id,step_name,attempt_no),
 FOREIGN KEY(company_id,ticket_id,plan_id) REFERENCES finalisation_plans(company_id,ticket_id,id),
 FOREIGN KEY(company_id,ticket_id,artifact_version_id) REFERENCES finalisation_artifacts(company_id,ticket_id,id));
`;
const guards = (['artifact','plan','step'] as const).map(kind => {
  const table = kind === 'artifact' ? 'finalisation_artifacts' : kind === 'plan' ? 'finalisation_plans' : 'finalisation_steps';
  const fields = kind === 'artifact' ? ['series_root_id','predecessor_id','version','state','kind'] : kind === 'plan' ? ['prior_plan_id','disposition'] : ['plan_id','artifact_version_id','step_name','attempt_no','classification'];
  return `
CREATE TRIGGER IF NOT EXISTS ${table}_immutable_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_immutable_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable finalisation metadata'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_envelope BEFORE INSERT ON ${table} BEGIN
 SELECT CASE WHEN NOT (json_extract(NEW.canonical_json,'$.company') IS NEW.company_id
 AND json_extract(NEW.canonical_json,'$.ticket') IS NEW.ticket_id AND json_extract(NEW.canonical_json,'$.actor') IS NEW.recorded_by
 AND json_extract(NEW.canonical_json,'$.request_key') IS NEW.request_key
 ${fields.map(k => `AND json_extract(NEW.canonical_json,'$.payload.${k}') IS NEW.${k}`).join('\n')}) THEN RAISE(ABORT,'Metadata envelope mismatch') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM events e WHERE e.id=NEW.metadata_event_id AND e.actor_id=NEW.recorded_by
   AND e.type='finalisation.metadata.${kind}' AND e.entity_type='ticket' AND e.entity_id=NEW.ticket_id
   AND e.created_at=NEW.recorded_at AND json_extract(e.payload,'$.company')=NEW.company_id
   AND json_extract(e.payload,'$.hash')=NEW.hash AND json_extract(e.payload,'$.request_key')=NEW.request_key)
 THEN RAISE(ABORT,'Metadata provenance mismatch') END;
END;`;
}).join('\n');
export const FINALISATION_METADATA_SCHEMA = tables + guards + `
CREATE TRIGGER IF NOT EXISTS finalisation_artifact_chain BEFORE INSERT ON finalisation_artifacts WHEN NEW.predecessor_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM finalisation_artifacts p WHERE p.id=NEW.predecessor_id AND p.company_id=NEW.company_id AND p.ticket_id=NEW.ticket_id
  AND p.version+1=NEW.version AND COALESCE(p.series_root_id,p.id)=NEW.series_root_id AND p.kind=NEW.kind AND p.state<>'withdrawn'
  AND NOT EXISTS(SELECT 1 FROM finalisation_artifacts c WHERE c.predecessor_id=p.id)) THEN RAISE(ABORT,'Artifact CAS conflict') END;
END;
CREATE TRIGGER IF NOT EXISTS finalisation_plan_snapshot BEFORE INSERT ON finalisation_plans BEGIN
 SELECT CASE WHEN NEW.prior_plan_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM finalisation_plans p WHERE p.id=NEW.prior_plan_id
  AND p.company_id=NEW.company_id AND p.ticket_id=NEW.ticket_id AND NOT EXISTS(SELECT 1 FROM finalisation_plans c WHERE c.prior_plan_id=p.id))
 THEN RAISE(ABORT,'Plan CAS conflict') END;
 SELECT CASE WHEN NOT (${snapshotFresh('NEW.canonical_json','NEW.ticket_id','NEW.company_id')}) THEN RAISE(ABORT,'Stale plan snapshot') END;
END;
CREATE TRIGGER IF NOT EXISTS finalisation_step_membership BEFORE INSERT ON finalisation_steps BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM finalisation_plans p WHERE p.id=NEW.plan_id AND p.company_id=NEW.company_id AND p.ticket_id=NEW.ticket_id
  AND p.disposition='proposal' AND NOT EXISTS(SELECT 1 FROM finalisation_plans c WHERE c.prior_plan_id=p.id)
  AND p.hash=json_extract(NEW.canonical_json,'$.payload.plan_hash')
  AND (${snapshotFresh('p.canonical_json','p.ticket_id','p.company_id')})
  AND EXISTS(SELECT 1 FROM json_each(p.canonical_json,'$.payload.artifacts') e WHERE json_extract(e.value,'$.id')=NEW.artifact_version_id
    AND json_extract(e.value,'$.hash')=json_extract(NEW.canonical_json,'$.payload.artifact_hash')))
 THEN RAISE(ABORT,'Stale or inconsistent metadata observation') END;
 SELECT CASE WHEN NEW.attempt_no<>1+COALESCE((SELECT MAX(attempt_no) FROM finalisation_steps WHERE company_id=NEW.company_id AND ticket_id=NEW.ticket_id
  AND plan_id=NEW.plan_id AND artifact_version_id=NEW.artifact_version_id AND step_name=NEW.step_name),0)
 THEN RAISE(ABORT,'Observation attempt conflict') END;
END;
`;

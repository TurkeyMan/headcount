import { resolve } from 'node:path';
import { now, type DB } from './db.ts';
import type { Account, Position, Session, Staff, SwitchState, WorkerModelPair } from './harness.ts';
import type { AccountUsage } from './accounts.ts';
import type { StoredQuotaHolds } from './quota-hold.ts';

/** Account records for one machine sign-in or one profile share quota probes and ACP conversations. */
export function signInKey(a: Pick<Account, 'kind' | 'value'>): string {
  if (a.kind !== 'config_dir') return 'machine';
  const dir = resolve(a.value);
  return 'profile:' + (process.platform === 'win32' ? dir.toLowerCase() : dir);
}

type Bucket = 'gemini' | '3p';
const windowBucket = (key?: string): Bucket | undefined =>
  /^gemini:3p(?:[-:]|$)/.test(key ?? '') ? '3p' : /^gemini:gemini(?:[-:]|$)/.test(key ?? '') ? 'gemini' : undefined;

export function agyModelBucket(id: string, usage?: AccountUsage): Bucket | undefined {
  const modelName = usage?.models?.find(m => m.id === id)?.name?.replace(/\s*\([^)]*\)\s*$/, '');
  const groups = new Set(usage?.quota_groups?.flatMap(g => {
    const bucket = windowBucket(g.key);
    return bucket && modelName && g.models.includes(modelName) ? [bucket] : [];
  }));
  if (groups.size === 1) return groups.values().next().value;
  if (groups.size > 1) return undefined;
  if (/^(claude|gpt)(?:-|$)/i.test(id)) return '3p';
  if (/^(gemini|orchestrator)(?:-|$)/i.test(id)) return 'gemini';
  return undefined;
}

export function agyBucket(a: Pick<Account, 'parent_account_id'>): Bucket {
  return a.parent_account_id == null ? 'gemini' : '3p';
}

export function agyBucketReading(usage: AccountUsage, bucket: Bucket): AccountUsage {
  const models = (usage.models ?? []).filter(m => agyModelBucket(m.id, usage) === bucket);
  return {
    ...usage, models, windows: (usage.windows ?? []).filter(w => windowBucket(w.key) === bucket),
    quota_groups: usage.quota_groups?.filter(g => windowBucket(g.key) === bucket),
    default_model: models.some(m => m.id === usage.default_model) ? usage.default_model : undefined,
    model_first_seen: usage.model_first_seen && Object.fromEntries(Object.entries(usage.model_first_seen)
      .filter(([model]) => agyModelBucket(model, usage) === bucket)),
  };
}

// Older Serve versions copied one bucket's successful reading over the other. Never expose that
// data to selection, display or synchronization, even before the first successful refresh.
export function validateAgyUsage(a: Account): Account {
  if (!a.usage_json) return a;
  const usage = JSON.parse(a.usage_json) as AccountUsage & StoredQuotaHolds;
  if (!usage?.ok) return a;
  const bucket = agyBucket(a);
  const other = bucket === '3p' ? 'gemini' : '3p';
  if (!usage.windows?.some(w => windowBucket(w.key) === other)
      && !usage.quota_groups?.some(g => windowBucket(g.key) === other)
      && !usage.models?.some(m => agyModelBucket(m.id, usage) === other)) return a;
  const valid = agyBucketReading(usage, bucket);
  const { paused_until, paused_reason, quota_holds } = usage;
  const kept = valid.windows.length || valid.models.length ? valid : paused_until ? { paused_until, paused_reason, quota_holds } : null;
  return { ...a, usage_at: null, usage_json: kept && JSON.stringify(kept) };
}

/** Add the missing companion and move current routing preferences in the same transaction. Historical rows keep their IDs. */
export function addAgyCompanion(db: DB, primary: Account, name: string, backfill = false): void {
  const id = db.insertAccount(name, primary.provider, primary.kind, primary.value, '', now());
  db.run('UPDATE accounts SET parent_account_id=? WHERE id=?', primary.id, id);
  if (!backfill) return;
  const usage = primary.usage_json ? JSON.parse(primary.usage_json) as AccountUsage : undefined;
  const thirdParty = (model: string | null | undefined) => !!model && agyModelBucket(model, usage) === '3p';
  if (usage) {
    const { paused_until: _until, paused_reason: _reason, quota_holds: _holds, ...shared } = usage as AccountUsage & StoredQuotaHolds;
    db.run('UPDATE accounts SET usage_json=?, usage_at=? WHERE id=?', JSON.stringify(agyBucketReading(shared, '3p')), primary.usage_at, id);
    db.run('UPDATE accounts SET usage_json=? WHERE id=?', JSON.stringify(agyBucketReading(usage, 'gemini')), primary.id);
  }
  if (thirdParty(primary.default_model)) {
    db.run('UPDATE accounts SET default_model=? WHERE id=?', primary.default_model!, id);
    db.run('UPDATE accounts SET default_model=NULL WHERE id=?', primary.id);
  }
  for (const role of db.all<Position>('SELECT * FROM positions WHERE account_id=? OR json_valid(worker_model_pairs)', primary.id)) {
    const move = role.account_id === primary.id && thirdParty(role.model || primary.default_model);
    const pairs = JSON.parse(role.worker_model_pairs ?? '[]') as WorkerModelPair[];
    const moved = pairs.map(p => p.account_id === primary.id && thirdParty(p.model || primary.default_model) ? { ...p, account_id: id, account: name } : p);
    if (move || moved.some((pair, i) => pair !== pairs[i]))
      db.run('UPDATE positions SET account_id=?, worker_model_pairs=? WHERE id=?', move ? id : role.account_id, JSON.stringify(moved), role.id);
  }
  for (const person of db.all<Staff>('SELECT * FROM staff WHERE account_id=?', primary.id)) {
    if (thirdParty(person.model || primary.default_model)) db.run('UPDATE staff SET account_id=? WHERE id=?', id, person.id);
  }
  for (const session of db.all<Session>("SELECT * FROM sessions WHERE status IN ('queued','running','idle') AND (account_id=? OR json_valid(switch_json))", primary.id)) {
    const move = session.account_id === primary.id && thirdParty(session.model || primary.default_model);
    const change = JSON.parse(session.switch_json ?? '{}') as SwitchState;
    let changed = false;
    for (const target of [change.pending, change.handover]) {
      const requested = target?.model === undefined ? session.model : target.model;
      if (target && (target.account_id ?? session.account_id) === primary.id && thirdParty(requested ?? primary.default_model)) {
        target.account_id = id;
        changed = true;
      }
    }
    if (move || changed) db.run('UPDATE sessions SET account_id=?, switch_json=? WHERE id=?',
      move ? id : session.account_id, changed ? JSON.stringify(change) : session.switch_json ?? null, session.id);
  }
}

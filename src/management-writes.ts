// D67: exact current forms only. Synchronous DB-only tool graph, no arbitrary writer.
import { z } from 'zod';
import { TOOLS, callTool } from './tools.ts';
import type { Harness } from './harness.ts';

const fields = {
  position_define: ['slug','title','kind','reports_to','description','role_prompt','model','account','can_manage','expertise','network','project'],
  staff_hire: ['handle','name','kind','position','persona'],
  staff_set: ['handle','name','model','account','persona','expertise'],
  seat_assign: ['handle','position','until','remove'],
  project_define: ['slug','name','lead','status','health','now'],
} as const;
export type ManagementCommandName = keyof typeof fields;
export type ManagedCommand = Readonly<{ name: ManagementCommandName; args: Readonly<Record<string, any>>;
  expect?: Readonly<{ intent: 'create' }> }>;
type RelatedTarget = Readonly<{ kind: 'role'|'staff'|'account'; key: string; id: number|null }>;
type ProjectRef = Readonly<{ key: string; id: number|null }>;
/** T-309: a role's project binding, old → requested. Present only when position_define names `project`; to null is an explicit clear. */
export type ProjectRebinding = Readonly<{ from: ProjectRef|null; to: ProjectRef|null }>;
export type MutationScope = Readonly<{ command: ManagementCommandName; target: string; entityId: number|null;
  intent: 'create'|'update'|'assign'|'remove'; fields: readonly string[]; related: readonly RelatedTarget[];
  project?: ProjectRebinding }>;
export type ManagementWriteGrant = Readonly<MutationScope & { phase: 'write'|'outcome'; company: string; principal: string; staffId: number }>;
export type AuthorizeManagementWrite = (grant: ManagementWriteGrant) => boolean;
export class ManagementDenied extends Error { constructor() { super('Management action denied'); } }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'
  && !Array.isArray(value) && [null,Object.prototype].includes(Object.getPrototypeOf(value));
export function parseManagedCommand(value: unknown): ManagedCommand {
  if (!object(value) || Object.keys(value).some(key => !['name','args','expect'].includes(key))
    || typeof value.name !== 'string' || !Object.hasOwn(fields,value.name) || !object(value.args)) throw new ManagementDenied();
  const name = value.name as ManagementCommandName;
  if (Object.hasOwn(value,'expect') && (name !== 'position_define' || !object(value.expect)
    || Object.keys(value.expect).length !== 1 || value.expect.intent !== 'create')) throw new ManagementDenied();
  if (Object.keys(value.args).some(key => !(fields[name] as readonly string[]).includes(key))) throw new ManagementDenied();
  const def = TOOLS.find(tool => tool.name === name)!;
  const parsed = z.object(def.shape).strict().safeParse(value.args);
  if (!parsed.success) throw new ManagementDenied();
  const args = structuredClone(parsed.data);
  if (name === 'seat_assign' && (Object.hasOwn(args,'remove') && args.remove !== true
    || args.remove === true && Object.hasOwn(args,'until'))) throw new ManagementDenied();
  return Object.freeze({ name, args: Object.freeze(args),
    ...(Object.hasOwn(value,'expect') ? { expect: Object.freeze({ intent: 'create' as const }) } : {}) });
}
function slug(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(value) || value.endsWith('-')) throw new ManagementDenied();
  return value;
}
function handle(value: unknown): string {
  if (typeof value !== 'string') throw new ManagementDenied();
  const canonical = value.replace(/^@/,'').toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(canonical)) throw new ManagementDenied();
  return canonical;
}
export function describeMutation(h: Harness, command: ManagedCommand): MutationScope {
  const {name,args} = command;
  const related = new Map<string, RelatedTarget>();
  const link = (kind: RelatedTarget['kind'], key: string, id: number|null) => {
    related.set(JSON.stringify([kind,key]), Object.freeze({kind,key,id}));
  };
  const role = (value: unknown) => {
    const key = slug(value), row = h.db.get<{id:number}>('SELECT id FROM positions WHERE slug=? AND deleted_at IS NULL',key);
    link('role',key,row?.id??null); return key;
  };
  const staff = (value: unknown) => {
    const key = handle(value), row = h.db.get<{id:number}>('SELECT id FROM staff WHERE handle=?',key);
    link('staff',key,row?.id??null); return key;
  };
  const account = (value: unknown) => {
    if (typeof value !== 'string' || !value || value.length > 128) throw new ManagementDenied();
    const row = h.db.get<{id:number}>('SELECT id FROM accounts WHERE name=?',value);
    link('account',value,row?.id??null);
  };
  let target: string, entityId: number|null, intent: MutationScope['intent'], project: ProjectRebinding|undefined;
  if (name === 'position_define') {
    target=slug(args.slug);
    const old=h.db.get<{id:number;reports_to:number|null;account_id:number|null;project_id:number|null}>('SELECT id,reports_to,account_id,project_id FROM positions WHERE slug=? AND deleted_at IS NULL',target);
    entityId=old?.id??null;intent=old?'update':'create';
    if (Object.hasOwn(args,'reports_to')) {
      if (old?.reports_to) role(h.position(old.reports_to).slug);
      if (args.reports_to) role(args.reports_to);
    }
    if (Object.hasOwn(args,'account')) {
      if (old?.account_id) account(h.account(old.account_id).name);
      if (args.account) account(args.account);
    }
    if (Object.hasOwn(args,'project')) {
      // Canonical slug only, resolved in this company: the same value is what the tool later binds.
      const from=old?.project_id ? h.db.get<{id:number;slug:string}>('SELECT id,slug FROM projects WHERE id=?',old.project_id) : undefined;
      const key=args.project==='' ? null : slug(args.project);
      const to=key===null ? null : Object.freeze({key,id:h.db.get<{id:number}>('SELECT id FROM projects WHERE slug=?',key)?.id??null});
      project=Object.freeze({from:from?Object.freeze({key:from.slug,id:from.id}):null,to});
    }
  } else if (name === 'staff_hire' || name === 'staff_set') {
    target=handle(args.handle);
    const old=h.db.get<{id:number;account_id:number|null}>('SELECT id,account_id FROM staff WHERE handle=?',target);
    entityId=old?.id??null;intent=name==='staff_hire'?'create':'update';
    if (name==='staff_hire') role(args.position);
    if (Object.hasOwn(args,'account')) {
      if (old?.account_id) account(h.account(old.account_id).name);
      if (args.account) account(args.account);
    }
  } else if (name === 'seat_assign') {
    const person=staff(args.handle), position=role(args.position);
    target=JSON.stringify([person,position]);entityId=null;intent=args.remove===true?'remove':'assign';
  } else {
    target=slug(args.slug);
    const old=h.db.get<{id:number;lead_id:number|null}>('SELECT id,lead_id FROM projects WHERE slug=?',target);
    entityId=old?.id??null;intent=old?'update':'create';
    if (!old && Object.hasOwn(args,'status')) throw new ManagementDenied(); // Current create form fixes Active.
    if (Object.hasOwn(args,'lead')) {
      if (old?.lead_id) staff(h.staff(old.lead_id).handle);
      if (args.lead) staff(args.lead);
    }
  }
  if (command.expect && (name !== 'position_define' || intent !== 'create' || entityId !== null)) throw new ManagementDenied();
  return Object.freeze({command:name,target,entityId,intent,
    fields:Object.freeze(Object.keys(args).sort()),
    related:Object.freeze([...related.values()].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))),
    ...(project ? {project} : {})});
}
export const sameMutation = (a: MutationScope,b: MutationScope) => JSON.stringify(a)===JSON.stringify(b);
export type ManagedResult = {kind:'completed'}|{kind:'failed'}|{kind:'denied'}|{kind:'unknown'};
/** Current five tool paths are synchronous, SQLite-only including renders/events/notices.
 * A changed handler/effect graph must be reviewed again; no async writer is accepted here.
 */
export function executeManagedTool(h: Harness, staffId: number, command: ManagedCommand, expected: MutationScope,
  authorizeInsideTransaction: (scope: MutationScope)=>void): ManagedResult {
  let entered=false, attempted=false, threw=false, toolError: unknown;
  try {
    if (h.db.raw.isTransaction !== false) return {kind:'denied'}; // Never join an unknown outer commit.
    h.db.tx(()=>{
      entered=true;
      const current=describeMutation(h,command);
      if (!sameMutation(current,expected)) throw new ManagementDenied();
      authorizeInsideTransaction(current);
      attempted=true;
      try { callTool({h,staffId},command.name,structuredClone(command.args)); }
      catch(error) {threw=true;toolError=error;throw error;}
      // Raw render/tool value intentionally does not escape this transaction.
    });
    return {kind:'completed'};
  } catch(error) {
    // DB.tx rethrows the same callback error only after successful rollback.
    if (threw && error===toolError) return {kind:'failed'};
    let inactive = false;
    try { inactive = h.db.raw.isTransaction === false; } catch { /* closed/broken DB cannot attest rollback */ }
    if (!attempted && inactive && (!entered || error instanceof ManagementDenied)) return {kind:'denied'};
    return {kind:'unknown'}; // Commit/rollback uncertainty is never a fabricated failure.
  }
}

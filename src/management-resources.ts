// D65 explicit projections. No listener, authentication, writes or generic legacy proxy.
import type { Harness, Position } from './harness.ts';

export type ManagementResource = 'state' | 'positions' | 'projects' | 'role-editor'
  | 'accounts' | 'role-runtime' | 'role-account-model';
export type ManagementRead = Readonly<{ resource: ManagementResource; target: string; role?: string; account?: string }>;
export type ManagementGrant = Readonly<{ company: string; principal: string; staffId: number;
  resource: ManagementResource; target: string }>;
export type AuthorizeManagement = (request: ManagementGrant) => boolean;

export function parseManagementRead(path: string): ManagementRead {
  if (typeof path !== 'string' || path.length > 1024 || path.includes('#')) throw Error('Unknown management resource');
  const parts = path.split('?');
  if (parts.length > 2) throw Error('Unknown management query');
  const query = new URLSearchParams(parts[1] ?? '');
  if (['state', 'positions', 'projects', 'accounts'].includes(parts[0]) && !query.size)
    return Object.freeze({ resource: parts[0] as ManagementResource, target: '*' });
  const role = /^(role-editor|role-runtime|role-account-model)\/([\w-]+)$/.exec(parts[0]);
  if (!role) throw Error('Unknown management resource');
  if (role[1] === 'role-account-model') {
    if (query.size !== 1 || !query.has('account')) throw Error('Exact role/account required');
    const account = query.get('account')!;
    if (!account || account.length > 128 || /[\x00-\x1f]/.test(account)) throw Error('Invalid account target');
    return Object.freeze({ resource: 'role-account-model', role: role[2], account,
      target: JSON.stringify([role[2], account]) });
  }
  if (query.size) throw Error('Unknown management query');
  return Object.freeze({ resource: role[1] as ManagementResource, target: role[2], role: role[2] });
}

function resolution(h: Harness, position: Position) {
  const value = h.explainRuntime(undefined, position);
  // A model supplied through host environment is not an approved environment export.
  const hiddenHostDefault = value.model_source === 'set for the whole host';
  if ((value.account !== null && typeof value.account !== 'string') || typeof value.account_source !== 'string'
    || (!hiddenHostDefault && value.model !== null && typeof value.model !== 'string') || typeof value.model_source !== 'string')
    throw Error('Runtime metadata unavailable');
  return { account: value.account, account_source: value.account_source,
    model: hiddenHostDefault ? null : value.model,
    model_source: hiddenHostDefault ? 'host default unavailable in this projection' : value.model_source };
}
function models(usage: string | null) {
  if (!usage) return null;
  let data: unknown;
  try { data = JSON.parse(usage); } catch { throw Error('Account model observation unavailable'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Account model observation unavailable');
  const value = data as { models?: unknown; default_model?: unknown };
  if (value.models === undefined) return null;
  if (!Array.isArray(value.models)) throw Error('Account model observation unavailable');
  return { models: value.models.map(item => {
    if (!item || typeof item.id !== 'string') throw Error('Account model observation unavailable');
    return { id: item.id, ...(typeof item.name === 'string' ? { name: item.name } : {}) };
  }), ...(typeof value.default_model === 'string' ? { default_model: value.default_model } : {}) };
}
export function managementValue(h: Harness, staffId: number, read: ManagementRead): unknown {
  if (read.resource === 'state') {
    const positions = h.positions();
    return { me: h.staff(staffId).handle,
      staff: h.staffList(true).map(staff => ({ handle: staff.handle, name: staff.name, kind: staff.kind, status: staff.status,
        positions: h.seatsOf(staff.id).map(position => ({ slug: position.slug, title: position.title, kind: position.kind })) })),
      org: positions.map(position => ({ slug: position.slug, title: position.title, kind: position.kind,
        reports_to: positions.find(parent => parent.id === position.reports_to)?.slug ?? null })),
      retired: h.db.get<{ n: number }>("SELECT COUNT(*) n FROM staff WHERE status='retired'")!.n,
      host: null, unread: null, decisions: null, accounts: null,
      unavailable: ['host', 'unread', 'decisions', 'accounts'] };
  }
  if (read.resource === 'positions') {
    const positions = h.positions();
    return positions.map(position => ({ slug: position.slug, title: position.title, kind: position.kind,
      reports_to: positions.find(parent => parent.id === position.reports_to)?.slug ?? null,
      occupants: h.occupants(position.id).map(staff => staff.handle), can_manage: !!position.can_manage }));
  }
  if (read.resource === 'projects') {
    return h.db.all<{ slug: string; name: string; lead_id: number | null; status: string; health: string; now: string }>(
      'SELECT slug,name,lead_id,status,health,now FROM projects ORDER BY slug')
      .map(project => {
        if (!['active', 'paused', 'complete'].includes(project.status) || !['green', 'amber', 'red'].includes(project.health))
          throw Error('Project summary unavailable');
        return { slug: project.slug, name: project.name, lead: project.lead_id === null ? null : h.staff(project.lead_id).handle,
          status: project.status, health: project.health, now: project.now };
      });
  }
  if (read.resource === 'accounts') return { default: h.defaultAccount()?.name ?? null,
    accounts: h.accounts().map(account => ({ name: account.name, provider: account.provider, usage: models(account.usage_json) })) };
  const position = h.position(read.role!);
  if (read.resource === 'role-editor') return { slug: position.slug, description: position.description,
    role_prompt: position.role_prompt, expertise: h.tagsOf('position', position.id),
    context: h.ctxList('position', position.id).map(note => ({ key: note.key, value: note.value })) };
  if (read.resource === 'role-runtime') {
    const workerModels: unknown = JSON.parse(position.worker_models ?? '[]');
    if (!Array.isArray(workerModels) || workerModels.length > 50
      || workerModels.some(model => typeof model !== 'string' || !model.trim() || model.length > 200))
      throw Error('Role model configuration unavailable');
    return { slug: position.slug, model: position.model ?? '',
      account: position.account_id ? h.account(position.account_id).name : '',
      worker_models: workerModels, resolved: resolution(h, position) };
  }
  const account = h.account(read.account!);
  const resolved = resolution(h, { ...position, account_id: account.id });
  return { slug: position.slug, account: account.name, model: resolved.model, model_source: resolved.model_source };
}

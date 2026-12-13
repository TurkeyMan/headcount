// Opt-in disposable HTTP seam. Does not listen or supply authentication/policy.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CompanyGateway } from './company-gateway.ts';
import { parseManagementRead } from './management-resources.ts';

export type ResolveCredential = (request: IncomingMessage) => unknown | Promise<unknown>;
export type CompanyTransportOptions = {
  gateway: CompanyGateway;
  resolveCredential: ResolveCredential;
  // Trusted mount configuration, never derived from Host/Forwarded headers.
  expectedOrigin: string;
  // Explicit opt-in only. Staff/log grants are separately mandatory in the gateway.
  paneReads?: boolean;
  managementReads?: boolean;
};

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const send = (res: ServerResponse, status: number, value: unknown) => {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
};
async function body(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > 2_000_000) throw new RequestError(413, 'Request too large');
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RequestError(400, 'Invalid JSON'); }
}
const cursorFor = (company: string, after: number) => Buffer.from(JSON.stringify({ company, after })).toString('base64url');
function parseCursor(cursor: string | null, company: string): number | null {
  if (cursor === null) return null;
  try {
    if (!cursor || cursor.length > 512 || !/^[\w-]+$/.test(cursor)) throw Error();
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value.company !== company || !Number.isSafeInteger(value.after) || value.after < 0
      || cursorFor(company, value.after) !== cursor) throw Error();
    return value.after;
  } catch { throw new RequestError(400, 'Invalid company cursor'); }
}

// Returns false without touching the response for paths outside this opt-in seam.
// Mount callers must await the result; this function owns matched responses.
export function createCompanyTransport({ gateway, resolveCredential, expectedOrigin, paneReads = false, managementReads = false }: CompanyTransportOptions) {
  if (new URL(expectedOrigin).origin !== expectedOrigin) throw Error('expectedOrigin must be an explicit origin');
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/api/companies' && !path.startsWith('/api/companies/') && path !== '/api/outcomes') return false;
    try {
      const url = new URL(req.url!, expectedOrigin);
      if (url.origin !== expectedOrigin) throw new RequestError(400, 'Invalid request URL');
      if (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin)
        throw new RequestError(403, 'Cross-origin request refused');
      const match = /^\/api\/companies\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\/(tickets|events|actions)$/.exec(path);
      const pane = paneReads ? /^\/api\/companies\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\/pane\/(staff\/[\w-]+|conversation\/C-[1-9]\d*|session\/S-[1-9]\d*\/log)$/.exec(path) : null;
      const management = managementReads ? /^\/api\/companies\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\/management\/(state|positions|projects|accounts|(?:role-editor|role-runtime|role-account-model)\/[\w-]+)$/.exec(path) : null;
      const route = path === '/api/companies' ? 'companies' : path === '/api/outcomes' ? 'outcomes' : pane ? 'pane' : management ? 'management' : match?.[2];
      if (!route) throw new RequestError(404, 'Not found');
      if (req.method !== (route === 'actions' ? 'POST' : 'GET')) throw new RequestError(405, 'Method not allowed');
      const keys = [...url.searchParams.keys()];
      if (keys.some(k => route === 'management' ? !(management![2].startsWith('role-account-model/') && k === 'account')
        : route === 'pane' ? !(pane![2].startsWith('session/') && k === 'tail')
        : route === 'actions' ? k !== 'expect'
        : route !== 'events' || (k !== 'cursor' && k !== 'limit')) || new Set(keys).size !== keys.length)
        throw new RequestError(400, 'Unknown or repeated query parameter');
      if (route === 'pane' && pane![2].startsWith('session/') && url.searchParams.get('tail') !== '400')
        throw new RequestError(400, 'Bounded log tail required');
      if (route === 'management') {
        try { parseManagementRead(management![2] + url.search); }
        catch { throw new RequestError(400, 'Invalid management resource'); }
      }
      if (route === 'actions' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
        throw new RequestError(415, 'JSON only');
      // Resolve after the body arrives. A slow upload cannot retain old authorization.
      const command = route === 'actions' ? await body(req) : undefined;
      if (route === 'actions') {
        const requested = url.searchParams.get('expect');
        if (requested !== null && requested !== 'create'
          || (requested === 'create') !== Object.hasOwn(command ?? {},'expect')
          || requested === 'create' && (command?.name !== 'position_define' || command?.expect?.intent !== 'create'))
          throw new RequestError(400, 'Invalid command precondition');
      }
      const credential = await resolveCredential(req);
      if (credential === null || credential === undefined) throw new RequestError(403, 'Access denied');
      if (route === 'companies') send(res, 200, { companies: gateway.companies(credential) });
      else if (route === 'outcomes') send(res, 200, { outcomes: gateway.outcomes(credential) });
      else if (route === 'pane') send(res, 200, gateway.readPane(credential, pane![1],
        pane![2] + (pane![2].startsWith('session/') ? '?tail=400' : '')));
      else if (route === 'management') send(res, 200, gateway.readManagement(credential, management![1],
        management![2] + (url.search ? url.search : '')));
      else {
        const company = match![1];
        if (route === 'tickets') send(res, 200, gateway.read(credential, company, 'tickets'));
        else if (route === 'events') {
          const after = parseCursor(url.searchParams.get('cursor'), company);
          const rawLimit = url.searchParams.get('limit') ?? '100';
          if (!/^(?:[1-9]\d?|100)$/.test(rawLimit)) throw new RequestError(400, 'Invalid event limit');
          const limit = Number(rawLimit);
          const snapshot = gateway.read(credential, company, 'events').value;
          const events = [...snapshot].sort((a, b) => (a.id as number) - (b.id as number));
          const oldest = events[0]?.id as number | undefined, newest = events.at(-1)?.id as number | undefined;
          // Conservative gap detection: recent100 is not a durable replay log.
          const resyncRequired = after === null || (newest === undefined ? after !== 0
            : after > newest || (oldest !== undefined && after < oldest - 1));
          const selected = events.filter(e => resyncRequired || (e.id as number) > after!).slice(0, limit);
          const position = selected.at(-1)?.id as number | undefined;
          send(res, 200, { company, events: selected, cursor: cursorFor(company, position ?? newest ?? 0),
            window: 100, limit, complete: false, resyncRequired });
        } else {
          const action = gateway.action(credential, company, command);
          // Never cancel or retarget accepted work on disconnect/navigation. No retry.
          await action.execute();
          send(res, 200, { origin: action.origin });
        }
      }
    } catch (error) {
      // Gateway denies are deliberately opaque; tool errors stay in origin outcomes.
      send(res, error instanceof RequestError ? error.status : 403,
        { ok: false, error: error instanceof RequestError ? error.message : 'Access denied' });
    }
    return true;
  };
}

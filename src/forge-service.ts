
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HarnessError, type Harness } from './harness.ts';
import { ForgeTransportError, type ForgeTransport } from './forge-host.ts';
import { verifiedForgeInstallation, setVerifiedForgeConnection, type RepositoryInput } from './forge-config.ts';
import type { CheckObservation } from './forge-ci.ts';
import type { PullKey, PullResponse } from './forge-merge.ts';
import type { FeedbackCursors, FeedbackRead } from './forge-feedback.ts';
import type { IssueCursors, IssuesRead } from './forge-issues.ts';

export interface ForgeBrowser { session: string; callback: string }
interface CompanyRequest { company: string }
interface InstallationRequest extends CompanyRequest { installationRef: string }
interface ObservationRequest extends InstallationRequest { generation: number; repositoryId: string }
export type ForgeConnectStatus = { state: 'pending' | 'denied' | 'expired' }
  | { state: 'verified'; installationId: string; ownerId: string; installationRef: string };

/** The service keeps OAuth, keys and tokens behind this interface. */
export interface ForgeService {
  beginConnect(request: CompanyRequest & { installationId?: string; browser?: ForgeBrowser }): Promise<{ attempt: string; url: string }>;
  connectionStatus(request: CompanyRequest & { attempt: string }): Promise<ForgeConnectStatus>;
  listRepositories(request: InstallationRequest): Promise<RepositoryInput[]>;
  readPull(request: ObservationRequest & { pullNumber: string; etag?: string }): Promise<PullResponse>;
  readChecks(request: ObservationRequest & { head: string; base: string; rollup?: boolean }): Promise<Omit<CheckObservation, 'key'> | undefined>;
  readFeedback?(request: ObservationRequest & { pullNumber: string; cursors: FeedbackCursors; threads: boolean }): Promise<FeedbackRead>;
  readIssues?(request: ObservationRequest & { cursors: IssueCursors; linkedSince?: string }): Promise<IssuesRead>;
}

const connectInput = z.object({
  account_id: z.number().int().positive().optional(),
  expected_generation: z.number().int().nonnegative(),
  installation_id: z.string().regex(/^[1-9]\d{0,18}$/).optional(),
}).strict().refine(input => input.account_id !== undefined || input.expected_generation === 0);
const finishInput = z.object({ attempt: z.uuid() }).strict();

interface Attempt {
  company: string;
  by: number;
  browserSession?: string;
  serviceAttempt: string;
  input: z.infer<typeof connectInput>;
  expires: number;
  finishing: boolean;
}

const ATTEMPT_LIFETIME = 10 * 60_000;
const MAX_ATTEMPTS = 32;

function requireHumanManager(h: Harness, by: number) {
  const actor = h.staff(by);
  if (actor.kind !== 'human' || actor.status !== 'active' || !h.canManage(actor)) throw new HarnessError('Only a human company manager can connect GitHub.');
}

function browserUrl(value: string) {
  try {
    const url = new URL(value);
    if (!url.username && !url.password && url.origin === 'https://github.com' &&
        /^(?:\/login\/oauth\/authorize|\/apps\/[a-z0-9-]+\/installations\/new)$/.test(url.pathname)) return url.href;
  } catch { /* malformed service reply */ }
  throw new HarnessError('The forge service returned an invalid authorization URL.');
}

function serviceUnavailable(): never {
  throw new HarnessError('GitHub authorization is unavailable. Start a new connection attempt.');
}

export class ForgeConnect {
  private readonly attempts = new Map<string, Attempt>();
  private starting = 0;

  private readonly service: ForgeService;
  private readonly clock: () => number;

  constructor(service: ForgeService, clock: () => number = Date.now) {
    this.service = service;
    this.clock = clock;
  }

  async begin(h: Harness, by: number, body: unknown, browser?: ForgeBrowser) {
    requireHumanManager(h, by);
    const parsed = connectInput.safeParse(body);
    if (!parsed.success) throw new HarnessError('Choose a current forge account or connect a new one.');
    const input = parsed.data;
    if (input.account_id !== undefined && !h.db.get('SELECT 1 FROM forge_accounts WHERE id=? AND generation=?',
      input.account_id, input.expected_generation)) throw new HarnessError('The forge account changed. Reload and try again.');
    for (const [key, attempt] of this.attempts) {
      if (attempt.expires <= this.clock()) this.attempts.delete(key);
    }
    if (this.attempts.size + this.starting >= MAX_ATTEMPTS) throw new HarnessError('Too many GitHub connection attempts. Try again shortly.');
    const company = h.context.id;
    this.starting++;
    let reply: Awaited<ReturnType<ForgeService['beginConnect']>>;
    try { reply = await this.service.beginConnect({ company, ...(input.installation_id ? { installationId: input.installation_id } : {}), ...(browser ? { browser } : {}) }); }
    catch { return serviceUnavailable(); }
    finally { this.starting--; }
    const url = browserUrl(reply.url);
    if (typeof reply.attempt !== 'string' || !reply.attempt || reply.attempt.length > 256) return serviceUnavailable();
    const attempt = randomUUID();
    this.attempts.set(attempt, { company, by, browserSession: browser?.session, serviceAttempt: reply.attempt, input, expires: this.clock() + ATTEMPT_LIFETIME, finishing: false });
    return { url, attempt };
  }

  async finish(h: Harness, by: number, body: unknown, browser?: ForgeBrowser, authorized = () => true) {
    requireHumanManager(h, by);
    const parsed = finishInput.safeParse(body);
    const key = parsed.success ? parsed.data.attempt : '';
    const attempt = this.attempts.get(key);
    if (!attempt || attempt.company !== h.context.id || attempt.by !== by || attempt.browserSession !== browser?.session || attempt.expires <= this.clock()) {
      throw new HarnessError('The GitHub connection attempt expired. Start a new one.');
    }
    if (attempt.finishing) return { state: 'pending' as const };
    attempt.finishing = true;
    try {
      let status: ForgeConnectStatus;
      try { status = await this.service.connectionStatus({ company: attempt.company, attempt: attempt.serviceAttempt }); }
      catch { return serviceUnavailable(); }
      if (status.state === 'pending') return { state: status.state };
      if (status.state !== 'verified') {
        this.attempts.delete(key);
        return { state: status.state };
      }
      if (attempt.input.installation_id !== undefined && status.installationId !== attempt.input.installation_id) {
        this.attempts.delete(key);
        throw new HarnessError('GitHub authorized a different installation. Start a new connection attempt.');
      }
      let repositories: RepositoryInput[];
      try { repositories = await this.service.listRepositories({ company: attempt.company, installationRef: status.installationRef }); }
      catch { return serviceUnavailable(); }
      if (attempt.expires <= this.clock()) throw new HarnessError('The GitHub connection attempt expired. Start a new one.');
      requireHumanManager(h, by);
      if (!authorized()) throw new HarnessError('The browser authorization changed. Start a new connection attempt.');
      const saved = setVerifiedForgeConnection(h, by, {
        ...attempt.input, installation_id: status.installationId, credential_ref: status.installationRef, repositories,
      }, status.ownerId);
      this.attempts.delete(key);
      return { state: 'connected' as const, accounts: saved.accounts };
    } finally {
      attempt.finishing = false;
    }
  }
}

export function forgeServiceTransport(h: Harness, service: ForgeService): ForgeTransport {
  function request(key: PullKey, reference: string): ObservationRequest {
    const installationRef = verifiedForgeInstallation(h, key, reference);
    if (!installationRef) throw new Error('The repository has no verified forge installation.');
    return { company: key.company, installationRef, generation: key.generation, repositoryId: key.repository };
  }
  return {
    async pull({ key, credentialRef, etag }) {
      try {
        return await service.readPull({ ...request(key, credentialRef), pullNumber: key.change, etag });
      } catch (error) {
        if (error instanceof ForgeTransportError) return { status: error.status, retryAt: error.retryAt };
        throw error;
      }
    },
    async checks(target, credentialRef, rollup) {
      const observation = await service.readChecks({
        ...request(target.key, credentialRef), head: target.head, base: target.base, rollup,
      });
      if (observation) return { ...observation, key: target.key };
    },
    ...(service.readFeedback ? {
      feedback: (target, credentialRef, cursors, threads) => service.readFeedback!({
        ...request(target.key, credentialRef), pullNumber: target.key.change, cursors, threads,
      }),
    } : {}),
    ...(service.readIssues ? {
      issues: (target, credentialRef, cursors) => service.readIssues!({ ...request(target.key, credentialRef), cursors, linkedSince: target.linkedSince }),
    } : {}),
  };
}

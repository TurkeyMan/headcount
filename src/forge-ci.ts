import type { Harness } from './harness.ts';
import type { PinnedHead } from './reviews.ts';
import { forgeTargets, type ForgeConnection, type ForgeTarget, type PullKey } from './forge-merge.ts';

export interface SignoffCandidate {
  signoff: { mode: 'author' | 'review' | 'legacy'; reason?: string; heads?: PinnedHead[]; review_event_id?: number };
  by: number;
  binding: string;
  retryAfter?: CiOutcome['checks'];
}

export interface CiOutcome {
  state: 'pass' | 'fail';
  checks: { key: PullKey; head: string; name: string; publisher: string; attempt: number; url: string; state: string }[];
}

interface RequiredCheck { name: string; publisher: string }
interface Check extends RequiredCheck {
  attempt: number;
  state: 'queued' | 'running' | 'success' | 'failure' | 'other';
  url: string;
}
export interface CheckObservation {
  key: PullKey;
  testedSha: string;
  base: string;
  checks: Check[];
}
/** The pull request as the forge reports it now. */
export interface PullState {
  key: PullKey;
  head: string;
  base: string;
}
export interface CiTransport {
  checks(target: ForgeTarget, credentialRef: string): Promise<CheckObservation | undefined>;
  pull(target: ForgeTarget, credentialRef: string): Promise<PullState | undefined>;
}
interface CiPolicy {
  connection: ForgeConnection;
  requirements: ReadonlyMap<string, RequiredCheck[]>;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function resultsUrl(link: string) {
  try {
    const url = new URL(link);
    return url.origin === 'https://github.com' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function configuredTargets(heads: PinnedHead[], company: string, policy?: CiPolicy) {
  if (!policy || policy.connection.company !== company) return;
  const targets = forgeTargets(heads, policy.connection)?.map(target => ({
    target, required: policy.requirements.get(target.key.repository)?.map(rule => ({ ...rule })),
  }));
  if (!targets?.every(target => target.required?.length)) return;
  return targets;
}

function checkResults(target: ForgeTarget, required: RequiredCheck[], observation: CheckObservation) {
  if (!same(target.key, observation.key) || target.head !== observation.testedSha || target.base !== observation.base) return;
  const checks: CiOutcome['checks'] = [];
  for (const rule of required) {
    const matching = observation.checks.filter(check => check.name === rule.name && check.publisher === rule.publisher)
      .sort((a, b) => b.attempt - a.attempt);
    const latest = matching[0];
    if (!latest || !Number.isSafeInteger(latest.attempt) || latest.attempt <= 0 || !resultsUrl(latest.url)
      || matching[1]?.attempt === latest.attempt) return;
    checks.push({ ...latest, head: target.head, key: target.key });
  }
  return checks;
}

/** One fixture poll, with no network implementation and no Serve entry point. */
export async function pollForgeCi(h: Harness, ticket: number, policy: () => CiPolicy | undefined,
  read: CiTransport) {
  const pending = h.pendingForgeSignoff(ticket);
  if (!pending?.candidate.signoff.heads?.length) return;
  const heads = pending.candidate.signoff.heads;
  const config = policy();
  const targets = configuredTargets(heads, h.context.id, config);
  if (!config || !targets) return;
  const checks: CiOutcome['checks'] = [];
  for (const { target, required } of targets) {
    let observation: CheckObservation | undefined;
    try {
      observation = await read.checks(structuredClone(target), config.connection.credentialRef);
    } catch {
      return;
    }
    const observed = observation && required && checkResults(target, required, observation);
    if (!observed) return;
    checks.push(...observed);
  }
  for (const failed of pending.candidate.retryAfter ?? []) {
    const retest = checks.find(check => check.key.forge === failed.key.forge && check.key.authority === failed.key.authority
      && check.key.repository === failed.key.repository && check.key.change === failed.key.change
      && check.name === failed.name && check.publisher === failed.publisher);
    if (retest && retest.attempt <= failed.attempt) return;
  }
  if (!checks.some(check => check.state === 'failure') && !checks.every(check => check.state === 'success')) return;
  // Checks on the signed-off SHA count only while every PR still points at it, so a push during CI blocks the outcome.
  for (const { target } of targets) {
    let pull: PullState | undefined;
    try {
      pull = await read.pull(structuredClone(target), config.connection.credentialRef);
    } catch {
      return;
    }
    if (!pull || !same(pull.key, target.key) || pull.head !== target.head || pull.base !== target.base) return;
  }
  if (checks.some(check => check.state === 'failure')) {
    return h.applyForgeCi(ticket, pending, { state: 'fail', checks }, stillConfigured);
  }
  if (checks.every(check => check.state === 'success')) {
    return h.applyForgeCi(ticket, pending, { state: 'pass', checks }, stillConfigured);
  }

  function stillConfigured() {
    return same(targets, configuredTargets(heads, h.context.id, policy()));
  }
}

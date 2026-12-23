import type { Harness } from './harness.ts';
import type { PinnedHead } from './reviews.ts';
import { forgeConnectionForTarget, forgeTargets, type ForgeConnections, type ForgeTarget, type PullKey } from './forge-merge.ts';

export interface SignoffCandidate {
  signoff: { mode: 'author' | 'review' | 'legacy'; reason?: string; heads?: PinnedHead[]; review_event_id?: number };
  by: number;
  binding: string;
  retryAfter?: CiOutcome['checks'];
}

export interface CiOutcome {
  state: 'pass' | 'fail';
  checks: { key: PullKey; head: string; name: string; publisher: string; suite?: number; attempt: number; url: string; state: string }[];
}

interface RequiredCheck { name: string; publisher: string }
interface Check extends RequiredCheck {
  /** The check suite the run belongs to. Same-named runs in different suites are different checks. */
  suite?: number;
  attempt: number;
  /** `neutral` is GitHub's neutral or skipped conclusion; `other` is any state that never passes, such as stale. */
  state: 'queued' | 'running' | 'success' | 'neutral' | 'failure' | 'other';
  url: string;
}
export interface CheckSuite {
  id: number;
  app: string;
  completed: boolean;
  /** How many latest check runs GitHub reports in this suite. */
  runs: number;
}
export interface CheckObservation {
  key: PullKey;
  testedSha: string;
  base: string;
  checks: Check[];
  /** The head's check suites, read only for the rollup. Absent means unknown or changing while it was read. */
  suites?: CheckSuite[];
}
/** The pull request as the forge reports it now. */
export interface PullState {
  key: PullKey;
  head: string;
  base: string;
}
export interface CiTransport {
  /** With `rollup`, also report the head's check suites. */
  checks(target: ForgeTarget, credentialRef: string, rollup: boolean): Promise<CheckObservation | undefined>;
  pull(target: ForgeTarget, credentialRef: string): Promise<PullState | undefined>;
}
interface CiPolicy {
  connection: ForgeConnections;
  requirements: ReadonlyMap<string, RequiredCheck[]> | ((key: PullKey) => RequiredCheck[]);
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

export interface CiVerdict {
  /** `incomplete`: the observation cannot decide, even if some check already failed. */
  state: 'pass' | 'fail' | 'pending' | 'incomplete';
  /** The latest attempt of each counted check. */
  checks: Check[];
  /** What keeps the head from passing, for people. */
  waiting: string[];
}

/**
 * The CI verdict on one exact head, shared by the sign-off poller, ready flips and merges.
 * Named rules: each rule's latest attempt must succeed. No named rules: GitHub's check-run rollup on the head. It needs at
 * least one run, every suite that has runs completed, every run's suite listed with exactly the runs it reports, and each
 * check's latest attempt successful, neutral or skipped. A check is a name and App within one suite. Workflows add runs as
 * earlier jobs finish, hence the completed suites. Suites without runs are ignored, as GitHub does: every installed App gets one.
 * A missing, ambiguous, inconsistent or unverifiable observation is never a pass.
 */
export function ciVerdict(required: RequiredCheck[], observation: Pick<CheckObservation, 'checks' | 'suites'>): CiVerdict {
  const valid = (check: Check) => Number.isSafeInteger(check.attempt) && check.attempt > 0 && resultsUrl(check.url);
  const latestOf = (matching: Check[]) => {
    const sorted = [...matching].sort((a, b) => b.attempt - a.attempt);
    return sorted[0] && valid(sorted[0]) && sorted[1]?.attempt !== sorted[0].attempt ? sorted[0] : undefined;
  };
  const checks: Check[] = [], waiting: string[] = [];
  let incomplete = false;
  if (required.length) {
    for (const rule of required) {
      const matching = observation.checks.filter(check => check.name === rule.name && check.publisher === rule.publisher);
      const latest = latestOf(matching);
      if (!latest) { incomplete = true; waiting.push(`${rule.name} (${matching.length ? 'unreadable' : 'not run'})`); continue; }
      // A named check is its name and publisher in any suite, so retries match it the same way.
      const { suite: _, ...named } = latest;
      checks.push(named);
      if (latest.state !== 'success') waiting.push(`${rule.name} (${latest.state})`);
    }
  } else {
    const suites = observation.suites;
    const groups = new Map<string, Check[]>();
    for (const check of observation.checks) {
      const key = JSON.stringify([check.suite, check.name, check.publisher]);
      groups.set(key, [...groups.get(key) ?? [], check]);
    }
    for (const matching of groups.values()) {
      const latest = latestOf(matching);
      if (!latest) { incomplete = true; waiting.push(`${matching[0].name} (unreadable)`); continue; }
      checks.push(latest);
      if (latest.state !== 'success' && latest.state !== 'neutral') waiting.push(`${latest.name} (${latest.state})`);
    }
    if (!suites) { incomplete = true; waiting.push('check suites (unread or changing)'); }
    else {
      // Runs and suites are separate reads. They must describe the same inventory, or a job may be missing from the runs.
      const listed = new Set(suites.filter(suite => suite.runs > 0).map(suite => suite.id));
      const counted = (id: number) => checks.filter(check => check.suite === id).length;
      if (checks.some(check => check.suite === undefined || !listed.has(check.suite))
        || suites.some(suite => suite.runs > 0 && counted(suite.id) !== suite.runs)) {
        incomplete = true;
        waiting.push('check runs and suites (inconsistent)');
      }
      waiting.push(...suites.filter(suite => suite.runs > 0 && !suite.completed).map(suite => `${suite.app} check suite (running)`));
    }
    if (!groups.size) waiting.push('any check run (none reported)');
  }
  const state = incomplete ? 'incomplete' : checks.some(check => check.state === 'failure') ? 'fail' : waiting.length ? 'pending' : 'pass';
  return { state, checks, waiting };
}

function configuredTargets(heads: PinnedHead[], company: string, policy?: CiPolicy) {
  if (!policy) return;
  const requirements = policy.requirements;
  const targets = forgeTargets(heads, policy.connection)?.map(target => ({
    target,
    credentialRef: forgeConnectionForTarget(policy.connection, target.key)?.credentialRef,
    // An empty list is the rollup; an unknown repository has no policy at all.
    required: (typeof requirements === 'function' ? requirements(target.key) : requirements.get(target.key.repository))
      ?.map(rule => ({ ...rule })),
  }));
  if (!targets?.every(row => row.target.key.company === company && row.credentialRef && row.required)) return;
  return targets;
}

function checkResults(target: ForgeTarget, required: RequiredCheck[], observation: CheckObservation) {
  if (!same(target.key, observation.key) || target.head !== observation.testedSha || target.base !== observation.base) return;
  const verdict = ciVerdict(required, observation);
  if (verdict.state === 'incomplete') return;
  return { state: verdict.state, checks: verdict.checks.map(check => ({ ...check, head: target.head, key: target.key })) };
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
  let complete = true, failed = false, passed = true;
  for (const { target, required, credentialRef } of targets) {
    let observation: CheckObservation | undefined;
    try {
      observation = await read.checks(structuredClone(target), credentialRef!, !required!.length);
    } catch {
      // A denied or paused account leaves this target pending while other accounts can still be read.
    }
    const observed = observation && checkResults(target, required!, observation);
    if (!observed) { complete = false; continue; }
    checks.push(...observed.checks);
    failed ||= observed.state === 'fail';
    passed &&= observed.state === 'pass';
  }
  if (!complete) return;
  for (const failed of pending.candidate.retryAfter ?? []) {
    const retest = checks.find(check => check.head === failed.head
      && check.key.forge === failed.key.forge && check.key.authority === failed.key.authority
      && check.key.connection === failed.key.connection && check.key.repository === failed.key.repository && check.key.change === failed.key.change
      && check.suite === failed.suite && check.name === failed.name && check.publisher === failed.publisher);
    if (retest && retest.attempt <= failed.attempt) return;
  }
  if (!failed && !passed) return;
  // Checks on the signed-off SHA count only while every PR still points at it, so a push during CI blocks the outcome.
  for (const { target, credentialRef } of targets) {
    let pull: PullState | undefined;
    try {
      pull = await read.pull(structuredClone(target), credentialRef!);
    } catch {
      return;
    }
    if (!pull || !same(pull.key, target.key) || pull.head !== target.head || pull.base !== target.base) return;
  }
  return h.applyForgeCi(ticket, pending, { state: failed ? 'fail' : 'pass', checks }, stillConfigured);

  function stillConfigured() {
    return same(targets, configuredTargets(heads, h.context.id, policy()));
  }
}

// Injected source/in-process seam only. No SDK, process, release or recovery implementation.
import { Harness } from './harness.ts';
import { DB } from './db.ts';
import { CompanyContext, companyRootKey } from './company.ts';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Outcome } from './host.ts';
import type { AccountUsage } from './accounts.ts';

export type EntryResult<T> = { kind: 'denied'; reason: string } | { kind: 'uncertain'; reason: string }
  | { kind: 'completed'; value: T };
export type ProviderPin = Readonly<{ company: string; companyHome: string; request: string;
  reason: 'turn' | 'probe'; account: number; runtime: 'claude' | 'codex'; model: string | null;
  session?: number; turn?: number; effort?: string; home?: string; prompt?: string; workdirs?: readonly string[] }>;
export type EntryLive = { abort(): void; steer?(text: string, urgent: boolean, asPrompt: string, convs: number[]): Promise<boolean> };
export type EntryControls = { signal: AbortSignal; onLive(live: EntryLive): void };
/** Trusted injected adapter owns shared admission/canonical identity/fence and dispatch.
 * denied means no reservation/start; uncertain retains capacity. completed is only an
 * application result, never whole-tree terminal proof. No direct provider fallback.
 * Actual service/IPC/native qualification and reconstruction admission remain gated.
 */
export type CoordinatedProviderEntry = {
  mode: 'disposable-in-process';
  turn(pin: ProviderPin, controls: EntryControls): Promise<EntryResult<Outcome>>;
  probe(pin: ProviderPin): Promise<EntryResult<AccountUsage>>;
};
type Binding = { entry: CoordinatedProviderEntry; uncertain: Set<string>; sequence: number;
  completed: Map<string, { pin: string; value: Outcome }>; completedProbes: Set<string> };
const bindings = new WeakMap<Harness, Binding>();
const fresh = new WeakSet<Harness>(), consumedRoots = new Set<string>();
const marker = '.coordinated-disposable';
/** Exclusive fresh disposable creation only; never enroll an existing/reopened DB.
 * The marker is a mode/bypass accident guard, NOT a freshness or anti-rollback oracle.
 * No production enrollment, restore, recovered admission or credential provisioning.
 */
export function createFreshProviderHarness(parent: string, name: string, company: string): Harness {
  if (!/^[a-zA-Z0-9][\w-]{0,100}$/.test(name)) throw Error('Single disposable directory name required');
  const canonical = realpathSync.native(parent);
  if (companyRootKey(canonical) !== companyRootKey(resolve(parent))) throw Error('Canonical disposable parent required');
  const home = join(canonical, name), key = companyRootKey(home);
  if (consumedRoots.has(key)) throw Error('Disposable root already consumed by this process');
  consumedRoots.add(key); // Failed/partial initialization never permits enrollment retry.
  mkdirSync(home); // Exclusive; existing, restored and aliased targets fail.
  writeFileSync(join(home, marker), 'disposable mode only; no recovered admission\n', { flag: 'wx' });
  const h = new Harness(new DB(new CompanyContext(home, company)));
  fresh.add(h);
  return h;
}
export const isProviderHome = (h: Harness) => existsSync(join(h.context.home, marker));
export function installProviderEntry(h: Harness, entry: CoordinatedProviderEntry) {
  if (!fresh.has(h)) throw Error('Fresh exclusive disposable enrollment required; no reconstruction');
  fresh.delete(h); // One-use enrollment is consumed before any fallible binding.
  if (entry?.mode !== 'disposable-in-process' || typeof entry.turn !== 'function' || typeof entry.probe !== 'function')
    throw Error('Complete disposable coordinated provider entry required');
  const old = bindings.get(h);
  if (old) throw Error('Provider entry cannot be replaced or re-enrolled');
  const fixed = Object.freeze({ mode: entry.mode, turn: entry.turn.bind(entry), probe: entry.probe.bind(entry) });
  bindings.set(h, { entry: fixed, uncertain: new Set(), completed: new Map(), completedProbes: new Set(), sequence: 0 });
}
export const hasProviderEntry = (h: Harness) => bindings.has(h);
// Application completion is not whole-tree proof. No caller-supplied release API exists.
export const hasUnprovenProviderEntry = (h: Harness) => {
  const bound = bindings.get(h);
  return !!bound && !!(bound.uncertain.size || bound.completed.size || bound.completedProbes.size);
};
function pin(h: Harness, request: ProviderPin): ProviderPin {
  if (request.company !== h.context.id || request.companyHome !== h.context.home
    || !Number.isSafeInteger(request.account) || request.account <= 0 || !request.request
    || !['claude', 'codex'].includes(request.runtime)) throw Error('Invalid provider pin');
  const copy = structuredClone(request);
  if (copy.workdirs) Object.freeze(copy.workdirs);
  return Object.freeze(copy);
}
function validate<T>(result: EntryResult<T>): EntryResult<T> {
  if (!result || !['denied', 'uncertain', 'completed'].includes(result.kind)
    || (result.kind !== 'completed' && typeof result.reason !== 'string')) throw Error('Invalid provider entry response');
  return result;
}
export async function enterProviderTurn(h: Harness, request: ProviderPin, controls: EntryControls): Promise<EntryResult<Outcome>> {
  const bound = bindings.get(h);
  if (!bound) throw Error('Coordinated entry unavailable');
  const captured = pin(h, request);
  if (bound.uncertain.has(captured.request)) return { kind: 'uncertain', reason: 'Prior start remains uncertain' };
  const prior = bound.completed.get(captured.request);
  if (prior) return prior.pin === JSON.stringify(captured)
    ? { kind: 'completed', value: structuredClone(prior.value) }
    : { kind: 'uncertain', reason: 'Completed request pin changed' };
  // Mark before invoking the injected boundary; throw/malformed response cannot enable replay.
  bound.uncertain.add(captured.request);
  let accepting = true, live = false, invalidControl = false;
  try {
    const result = validate(await bound.entry.turn(captured, { signal: controls.signal,
      onLive: entry => {
        if (!accepting || live) {
          invalidControl = true; bound.uncertain.add(captured.request);
          try { entry?.abort(); } catch { /* No terminal proof inferred. */ }
          return;
        }
        live = true; controls.onLive(entry);
      } }));
    accepting = false;
    if (invalidControl) return { kind: 'uncertain', reason: 'Duplicate or late runtime control' };
    if (result.kind === 'denied' && live) return { kind: 'uncertain', reason: 'Exposed runtime cannot claim denied admission' };
    if (result.kind === 'completed') {
      if (!result.value || typeof result.value !== 'object') throw Error('Invalid turn result');
      bound.completed.set(captured.request, { pin: JSON.stringify(captured), value: structuredClone(result.value) });
    }
    if (result.kind !== 'uncertain') bound.uncertain.delete(captured.request);
    return structuredClone(result);
  } catch { return { kind: 'uncertain', reason: 'Provider entry outcome unknown' }; }
  finally { accepting = false; }
}
export async function enterProviderProbe(h: Harness, account: number, runtime: 'claude' | 'codex'): Promise<EntryResult<AccountUsage>> {
  const bound = bindings.get(h);
  if (!bound) throw Error('Coordinated entry unavailable');
  const key = `probe:${account}`;
  if (bound.uncertain.has(key)) return { kind: 'uncertain', reason: 'Prior probe remains uncertain' };
  const captured = pin(h, { company: h.context.id, companyHome: h.context.home, account, runtime,
    model: null, reason: 'probe', request: `${key}:${++bound.sequence}` });
  bound.uncertain.add(key);
  try {
    const result = validate(await bound.entry.probe(captured));
    if (result.kind === 'completed' && (!result.value || typeof result.value.ok !== 'boolean'
      || typeof result.value.checked_at !== 'string' || !Array.isArray(result.value.windows) || !Array.isArray(result.value.models)))
      throw Error('Invalid probe result');
    if (result.kind === 'completed') bound.completedProbes.add(captured.request);
    if (result.kind !== 'uncertain') bound.uncertain.delete(key);
    return structuredClone(result);
  } catch { return { kind: 'uncertain', reason: 'Provider probe outcome unknown' }; }
}

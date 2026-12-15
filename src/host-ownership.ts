// T-283: exclusive per-home Host ownership. An OS-held endpoint, freed by the kernel when the holding process dies, decides
// which process may run the Host on a company home. Acquisition is a single listen with no probe/unlink step: two concurrent
// starts resolve to exactly one winner. The endpoint proves only that no other live process holds the home; it says nothing
// about provider children a dead owner left behind (they do not inherit it: libuv pipe handles are non-inheritable on
// Windows and CLOEXEC on Linux). PID, start time, heartbeat and timeouts are diagnostics, never proof.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { canonicalHomeKey, CompanyContext, FIXTURE_MARKER, insideTemp } from './company.ts';

const brand = Symbol('HostOwnership');

/** The canonical home key: a realpath, case-folded on Windows. Never a caller-supplied company ID. */
function homeKey(home: string) {
  try { return canonicalHomeKey(home); }
  catch (error) { throw new Error(`Host ownership cannot resolve home ${home}: ${(error as Error).message}`); }
}

/** The OS endpoint for a home. Windows: a named pipe (kernel object). Linux: an abstract-namespace unix socket (leading NUL, no file). */
export function ownershipEndpoint(home: string, platform: NodeJS.Platform = process.platform): string {
  const name = `harness-host-${createHash('sha256').update(homeKey(home)).digest('hex').slice(0, 32)}`;
  if (platform === 'win32') return `\\\\.\\pipe\\${name}`;
  if (platform === 'linux') return `\0${name}`;
  // macOS/BSD have no abstract socket namespace; a filesystem socket needs probe-then-unlink, which races. Separate design.
  throw new Error(`Host ownership is not supported on ${platform}: it needs its own exclusion design (no filesystem socket fallback).`);
}

export class HostOwnershipRefused extends Error {}

/** Proof that this process holds the home. Created only by acquireHostOwnership (or fixtureHostOwnership in disposable tests). */
export class HostOwnership {
  readonly [brand] = true;
  readonly key: string;
  readonly home: string;
  readonly endpoint: string;
  #server?: Server;
  #held = true;
  #attached?: object;
  private constructor(home: string, key: string, endpoint: string, server?: Server) {
    this.home = home; this.key = key; this.endpoint = endpoint; this.#server = server;
  }
  get held() { return this.#held; }
  /** True when this handle is held and covers this exact home. */
  covers(context: CompanyContext) { return this.#held && homeKey(context.home) === this.key; }
  /** One Host instance per acquired handle: a second Host on the same handle would supersede the first owner's nonce. */
  attach(host: object): boolean {
    if (this.#attached && this.#attached !== host) return false;
    this.#attached = host;
    return true;
  }
  /** Release the endpoint. The caller does this only after the Host has stopped using the home (process exit also releases). */
  release(): Promise<void> {
    if (!this.#held) return Promise.resolve();
    this.#held = false;
    const server = this.#server;
    this.#server = undefined;
    return server ? new Promise(r => server.close(() => r())) : Promise.resolve();
  }
  /** @internal */
  static make(home: string, key: string, endpoint: string, server?: Server) { return new HostOwnership(home, key, endpoint, server); }
}

/**
 * Acquire the home before anything writes to it (no DB open, no migration, no marker). On refusal nothing has been written:
 * the caller must exit or stay away from the home. The listening handle is unref'd so it never keeps the process alive.
 */
export function acquireHostOwnership(context: CompanyContext, opts: { platform?: NodeJS.Platform } = {}): Promise<HostOwnership> {
  const key = homeKey(context.home);
  const endpoint = ownershipEndpoint(context.home, opts.platform);
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy());   // nobody needs to talk to the owner: connecting proves nothing
    server.once('error', (error: NodeJS.ErrnoException) => {
      server.close();
      reject(error.code === 'EADDRINUSE' || error.code === 'EACCES'
        ? new HostOwnershipRefused(`Another process owns the Host for ${context.home}. Not starting; nothing was written.`)
        : new HostOwnershipRefused(`Could not acquire Host ownership for ${context.home} (${error.code ?? error.message}). Not starting; nothing was written.`));
    });
    server.listen({ path: endpoint, exclusive: true }, () => {
      server.unref();
      resolve(HostOwnership.make(context.home, key, endpoint, server));
    });
  });
}

/** In-process ownership for model-free tests on disposable homes only: no OS endpoint. Refused outside a fixture temp home. */
export function fixtureHostOwnership(context: CompanyContext): HostOwnership {
  if (!insideTemp(context.home)) throw new Error(`fixtureHostOwnership is for disposable temp homes only (${FIXTURE_MARKER} fixtures)`);
  return HostOwnership.make(context.home, homeKey(context.home), '(fixture)');
}

// ── the durable owner record (diagnostics plus nonce-bound clean handoff) ──

export type OwnerRecord = {
  v: 1; nonce: string; pid: number; pid_started_at: string; started_at: string; home: string;
  /** Written by the owner only after a verified drain, bound to its own nonce. The only accepted clean proof. */
  released?: { nonce: string; at: string; held: number[] };
};
export type PriorProof = { proof: 'clean' | 'unclean' | 'missing' | 'foreign' | 'unreadable'; prior?: OwnerRecord; detail: string };

export const ownerRecordPath = (context: CompanyContext) => join(context.home, 'host.owner');

/** Classify what the previous owner left. Only a released record bound to the record's own nonce is clean. */
export function readPriorOwner(context: CompanyContext): PriorProof {
  let text: string;
  try { text = readFileSync(ownerRecordPath(context), 'utf8'); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { proof: 'missing', detail: 'no owner record (first start under ownership, or written by a version without it)' }
      : { proof: 'unreadable', detail: `owner record unreadable: ${(error as Error).message}` };
  }
  let prior: OwnerRecord;
  try { prior = JSON.parse(text); } catch { return { proof: 'unreadable', detail: 'owner record is not valid JSON' }; }
  if (!prior || prior.v !== 1 || typeof prior.nonce !== 'string' || !prior.nonce)
    return { proof: 'unreadable', detail: 'owner record has no valid version and nonce' };
  if (!prior.released) return { proof: 'unclean', prior, detail: `previous owner ${prior.nonce.slice(0, 8)} (pid ${prior.pid}) did not record a clean handoff` };
  if (prior.released.nonce !== prior.nonce)
    return { proof: 'foreign', prior, detail: `clean record nonce ${String(prior.released.nonce).slice(0, 8)} is not the owner's ${prior.nonce.slice(0, 8)}` };
  // The owner writes its final heartbeat (clean, with its nonce) just before the handoff. A heartbeat from anyone else since then
  // (an older binary or an unowned process that never takes the lock) means the handoff no longer describes the last runtime.
  let alive: { nonce?: unknown; clean?: unknown } | undefined;
  try { alive = JSON.parse(readFileSync(context.hostAlivePath, 'utf8')); } catch { alive = undefined; }
  if (alive?.nonce !== prior.nonce || alive?.clean !== true)
    return { proof: 'foreign', prior, detail: `heartbeat was written by another process after owner ${prior.nonce.slice(0, 8)}'s clean handoff` };
  return { proof: 'clean', prior, detail: `previous owner ${prior.nonce.slice(0, 8)} recorded a clean handoff at ${prior.released.at}` };
}

function writeAtomic(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}`;
  try { writeFileSync(temporary, JSON.stringify(value)); renameSync(temporary, path); }
  catch (error) { rmSync(temporary, { force: true }); throw error; }
}

/** The new owner's record. Overwrites (and so retires) whatever clean record the previous owner left. Requires ownership. */
export function writeOwnerRecord(context: CompanyContext, ownership: HostOwnership): OwnerRecord {
  if (!ownership.covers(context)) throw new Error('Writing the owner record requires Host ownership of this home');
  mkdirSync(context.home, { recursive: true });
  const record: OwnerRecord = { v: 1, nonce: randomUUID(), pid: process.pid,
    pid_started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(), started_at: new Date().toISOString(), home: ownership.key };
  writeAtomic(ownerRecordPath(context), record);
  return record;
}

/** The clean handoff: same record, plus released bound to its nonce. Called only after the drain was verified. */
export function writeCleanHandoff(context: CompanyContext, ownership: HostOwnership, record: OwnerRecord, held: number[]) {
  if (!ownership.covers(context)) throw new Error('Writing the clean handoff requires Host ownership of this home');
  writeAtomic(ownerRecordPath(context), { ...record, released: { nonce: record.nonce, at: new Date().toISOString(), held } });
}

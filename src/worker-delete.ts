// T-237 / D-118: removing the files of a deleted worker's sessions. Pure filesystem helpers; the database side is Harness.deleteWorker.
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';

/** Whether path lies strictly inside root (both already absolute and resolved). */
export function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Remove a link itself, never what it points at: a file symlink unlinks; a directory symlink or Windows junction needs rmdir (non-recursive). */
function removeLink(path: string) {
  try { unlinkSync(path); } catch { rmdirSync(path); }
}

/**
 * Remove a directory tree that must lie inside `within` (T-217 rule, C-754). Every symlink and junction in it is removed as a link
 * first, so a `node_modules` junction into the live checkout can never be followed. Any remaining entry whose real path falls
 * outside the tree refuses the removal before anything else is deleted. Returns false if there was nothing to remove.
 */
export function removeTreeWithin(dir: string, within: string): boolean {
  const root = resolve(within), target = resolve(dir);
  if (!isInside(target, root)) throw new Error(`${target} is not inside ${root}`);
  if (!existsSync(target) && !isLink(target)) return false;
  // Canonical containment (T-237 review): a link anywhere on the way (an intermediate junction under the root) must not carry
  // the target outside. The parent is resolved, so a target that is itself a link is judged by where the link sits, not where it points.
  const realParent = realpathSync(resolve(target, '..')), realWithin = realpathSync(root);
  if (realParent !== realWithin && !isInside(realParent, realWithin)) throw new Error(`${target} resolves outside ${root}; nothing removed`);
  if (isLink(target)) { removeLink(target); return true; }   // the home itself is a link: drop the link, leave what it points at
  const realRoot = realpathSync(target);
  if (!isInside(realRoot, realWithin)) throw new Error(`${target} resolves outside ${root}; nothing removed`);
  // Pass 1: drop links, check that every real entry stays inside. Nothing but links is removed until the whole tree checks out.
  const links: string[] = [];
  const walk = (p: string) => {
    for (const name of readdirSync(p)) {
      const f = join(p, name);
      const st = lstatSync(f);
      if (st.isSymbolicLink()) { links.push(f); continue; }
      const real = realpathSync(f);
      if (real !== realRoot && !isInside(real, realRoot)) throw new Error(`${f} resolves outside ${target}`);
      if (st.isDirectory()) walk(f);
    }
  };
  walk(target);
  for (const l of links) removeLink(l);
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return true;
}

function isLink(p: string) { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }

/** A runtime-native session id we are willing to build a path from: a UUID, nothing that could widen a match. */
const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type NativeTarget = { session: number; runtime: string; files: string[]; dirs: string[]; unresolved?: string };

/**
 * The exact runtime-native transcript paths of one session (C-754 #6501): Claude Code's project file for the recorded
 * session id under the account's config dir, and its subagent folder; Codex's rollout for that thread id under CODEX_HOME.
 * Never a glob. What cannot be pinned down exactly is reported as unresolved, not guessed.
 */
export function nativeTranscriptTargets(s: { id: number; runtime: string | null; sdk_session_id: string | null; home_dir: string | null },
  configDir: string | undefined, env: NodeJS.ProcessEnv = process.env): NativeTarget {
  const runtime = s.runtime ?? 'claude', out: NativeTarget = { session: s.id, runtime, files: [], dirs: [] };
  const nid = s.sdk_session_id;
  if (!nid) return out;                                              // never started a runtime session: nothing native exists
  if (!NATIVE_ID.test(nid)) return { ...out, unresolved: `S-${s.id}: runtime session id is not a UUID; its native transcript was left alone` };
  if (runtime === 'claude') {
    if (!s.home_dir) return { ...out, unresolved: `S-${s.id}: no recorded working directory, so its Claude transcript path is unknown` };
    const root = join(configDir || env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects', s.home_dir.replace(/[^a-zA-Z0-9]/g, '-'));
    const file = join(root, `${nid}.jsonl`), dir = join(root, nid);
    if (existsSync(file)) out.files.push(file);
    if (existsSync(dir)) out.dirs.push(dir);
    return out;
  }
  if (runtime === 'codex') {
    const home = configDir || env.CODEX_HOME || join(homedir(), '.codex');
    for (const sub of ['sessions', 'archived_sessions']) {
      const dir = join(home, sub);
      if (!existsSync(dir)) continue;
      // Codex names rollouts rollout-<timestamp>-<thread id>.jsonl under dated folders: match the exact id, not a pattern.
      for (const f of readdirSync(dir, { recursive: true }) as string[])
        if (f.endsWith(`-${nid}.jsonl`) || f === `${nid}.jsonl`) out.files.push(join(dir, f));
    }
    return out;
  }
  return { ...out, unresolved: `S-${s.id}: unknown runtime ${runtime}; native transcript left alone` };
}

export type NativeSegment = { runtime: string; nid: string; account: string | null };

/**
 * Every native session a harness session ran as, with the account it ran under (T-237 reviews 1 and 2): earlier thread ids and
 * runtime/account switches, not only the current one. Attribution uses only the host's explicit provenance, whose ordering is:
 * - `segment` markers are written when a runtime actually starts a native session (host: Claude init, Codex thread/start), so a
 *   marker sits inside the run of the record (the epoch) whose account it ran under;
 * - a `switch` marker closes an epoch: its `from.nid` ran under `from.account` (a name; null = the machine's own sign-in);
 * - the current sdk id runs under the session's current account (the last epoch).
 * Content lines are not proof of where a native file was written: a translated switch appends the new Claude segment's entries
 * BEFORE writing the switch marker, and those entries exist only in the record until that id first runs. An id seen only in
 * content lines is returned in `unproven`, to be reported, never deleted under a guessed account. A Claude resume keeps its id
 * across an account move, so one id can be attributed to two accounts: both are returned.
 */
export function nativeSegments(lines: { src: string; nid?: string; sub?: string; e: any }[],
  current: { runtime: string | null; nid: string | null; account: string | null }): { segments: NativeSegment[]; unproven: NativeSegment[] } {
  const out = new Map<string, NativeSegment>(), seen = new Map<string, string>();   // seen: nid -> runtime, from content lines
  let epoch: { runtime: string; nid: string }[] = [];
  const close = (account: string | null) => {
    for (const s of epoch) out.set(`${s.runtime}\u0000${s.nid}\u0000${account ?? ''}`, { ...s, account });
    epoch = [];
  };
  for (const l of lines) {
    if (l.src === 'claude' || l.src === 'codex') { if (l.nid && !seen.has(l.nid)) seen.set(l.nid, l.src); continue; }
    const e = l.e ?? {};
    if (e.type === 'segment' && e.nid) epoch.push({ runtime: e.runtime ?? 'claude', nid: e.nid });
    else if (e.type === 'switch') {
      if (e.from?.nid) epoch.push({ runtime: e.from.runtime ?? 'claude', nid: e.from.nid });
      close(e.from?.account ?? null);
    }
  }
  if (current.nid) epoch.push({ runtime: current.runtime ?? 'claude', nid: current.nid });
  close(current.account);
  const segments = [...out.values()], proven = new Set(segments.map(s => s.nid));
  const unproven = [...seen].filter(([nid]) => !proven.has(nid)).map(([nid, runtime]) => ({ runtime, nid, account: null }));
  return { segments, unproven };
}

/** Remove what nativeTranscriptTargets found. Subagent folders hold only transcripts; they are removed link-safely within their project folder. */
export function removeNativeTargets(t: NativeTarget): { removed: number; failed: string[] } {
  let removed = 0; const failed: string[] = [];
  for (const f of t.files) { try { rmSync(f, { force: true }); removed++; } catch (e) { failed.push(`${f}: ${(e as Error).message}`); } }
  for (const d of t.dirs) { try { if (removeTreeWithin(d, resolve(d, '..'))) removed++; } catch (e) { failed.push(`${d}: ${(e as Error).message}`); } }
  return { removed, failed };
}

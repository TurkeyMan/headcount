// CI runs, artifacts and release assets of linked repositories, for agents who hold no GitHub credentials. Tools validate
// and queue; the company's Host, which alone holds credentials, runs the reads and downloads. Metadata reads have their
// own slots, so a large download never delays them, and MCP callers wait briefly for the answer. A download streams into a
// staging file in the company home under byte, time and concurrency limits, and is published as a new file Serve names in
// the caller's session home only if the caller still has the repository and a live session. Review PR heads are read the
// same way, so review requests, rebases and sign-offs pin heads without credentials on the caller's side.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { now } from './db.ts';
import { HarnessError, type Harness, type Session } from './harness.ts';
import type { ArtifactSource, ArtifactTarget, DownloadKind, PullHead } from './github-artifacts.ts';

export type ArtifactOpKind = 'runs' | 'artifacts' | 'releases' | 'download' | 'head';
type Op = {
  id: number; op: ArtifactOpKind; staff_id: number; session_id: number | null; project_id: number; account_id: number; repo_id: string;
  args: string; state: 'pending' | 'ready' | 'failed'; result: string | null; error: string | null;
};
type Binding = { project_id: number; account_id: number; repo_id: string; name: string };

/** The folder in a session home that downloads go to. Serve creates it and names every file in it. */
export const DOWNLOAD_DIR = 'forge-downloads';
const refuse = (why: string): never => { throw new HarnessError(why); };
const ID = /^[1-9]\d{0,18}$/;
const SHA = /^[a-f0-9]{40}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!\/)(?!.*\/$)(?!.*\.$)(?!.*\.lock(?:\/|$))[A-Za-z0-9._/-]{1,200}$/;
const WORKFLOW = /^(?:[1-9]\d{0,18}|[\w.-]{1,100}\.ya?ml)$/;
const RUN_STATUSES = ['completed', 'success', 'failure', 'cancelled', 'skipped', 'timed_out', 'action_required', 'in_progress', 'queued', 'waiting', 'pending'] as const;
const LIVE_SESSION = ['queued', 'running', 'idle'];
/** Downloads one caller may have waiting or running at once. */
const PENDING_DOWNLOADS = 3;

// ───────────────────────────── tool side: validate and queue ─────────────────────────────

/** The projects a caller may read: as for managed worktrees, its role's project, every project for a company-wide role, a person or a manager, and open assigned tickets' projects. */
function readableProjects(h: Harness, by: number, sessionId: number | null | undefined): 'all' | Set<number> {
  const me = h.staff(by);
  if (me.status !== 'active') refuse('Only active staff can read forge artifacts.');
  if (me.kind === 'human' || h.canManage(me)) return 'all';
  const s = sessionId == null ? undefined : h.session(sessionId);
  const roles = s && s.staff_id === by && s.position_id ? [h.position(s.position_id)] : h.seatsOf(by);
  if (roles.some(role => role.project_id === null)) return 'all';
  const projects = new Set(roles.map(role => role.project_id!));
  for (const row of h.db.all<{ project_id: number }>(`SELECT project_id FROM tickets WHERE assignee_id=? AND project_id IS NOT NULL
    AND status NOT IN ('done','cancelled')`, by)) projects.add(row.project_id);
  return projects;
}

/** Linked repositories readable through a connected account, read-only links included. */
const bindings = (h: Harness) => h.db.all<Binding>(`SELECT p.project_id, p.account_id, p.repo_id, r.name FROM forge_project_repositories p
  JOIN forge_account_repositories r USING (account_id, repo_id) JOIN projects j ON j.id=p.project_id JOIN forge_accounts a ON a.id=p.account_id
  WHERE j.status='active' AND a.credential_ref IS NOT NULL AND a.state<>'disconnected' ORDER BY p.project_id`);

/**
 * The linked repository the caller names by owner/name or numeric ID, or, when they name none, the only one linked to
 * their session's ticket project or role project. Read through the account that links it to a project the caller may read.
 */
function readTarget(h: Harness, by: number, sessionId: number | undefined, repo: string | undefined): Binding {
  const allowed = readableProjects(h, by, sessionId);
  const mine = bindings(h).filter(row => allowed === 'all' || allowed.has(row.project_id));
  if (repo !== undefined) {
    const wanted = repo.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/+$/, '').toLowerCase();
    const found = mine.filter(row => row.name === wanted || row.repo_id === wanted);
    if (!found.length) refuse(`${repo} is not a GitHub repository linked to a project you can read. Give owner/name of a repository under Projects → Forge repositories.`);
    const s = sessionId === undefined ? undefined : h.session(sessionId);
    const ticketProject = s?.ticket_id ? h.ticket(s.ticket_id).project_id : null;
    return found.find(row => row.project_id === ticketProject) ?? found[0];
  }
  const s = sessionId === undefined ? undefined : h.session(sessionId);
  const ticketProject = s?.ticket_id ? h.ticket(s.ticket_id).project_id : null;
  const roleProject = (s?.position_id ? [h.position(s.position_id)] : h.seatsOf(by)).find(role => role.project_id !== null)?.project_id ?? null;
  const project = ticketProject ?? roleProject;
  const linked = mine.filter(row => row.project_id === project);
  if (linked.length === 1) return linked[0];
  return refuse(linked.length ? 'Your project links several repositories. Name one with repo: ' + linked.map(row => row.name).join(', ')
    : 'Name the repository with repo (owner/name).');
}

/**
 * A queued operation's authority, as things are now: the caller is active and still covers the project the request went
 * through, which still links the repository through the same connected account. Running or publishing a download also
 * needs the caller's session to be live, with the same home.
 */
export function authorizeArtifactOp(h: Harness, op: Pick<Op, 'op' | 'staff_id' | 'session_id' | 'project_id' | 'account_id' | 'repo_id' | 'args'>,
  live = op.op === 'download') {
  const allowed = readableProjects(h, op.staff_id, op.session_id);
  if (allowed !== 'all' && !allowed.has(op.project_id)) refuse('Your role and assigned tickets no longer cover the project this request used.');
  if (!bindings(h).some(row => row.project_id === op.project_id && row.repo_id === op.repo_id && row.account_id === op.account_id))
    refuse('The project no longer links this repository through a connected forge account.');
  if (live) liveHome(h, op.staff_id, op.session_id, JSON.parse(op.args).home);
}

function liveHome(h: Harness, by: number, sessionId: number | null, home?: string) {
  const s = sessionId === null ? undefined : h.db.get<Session>('SELECT * FROM sessions WHERE id=?', sessionId);
  if (!s || s.staff_id !== by || !LIVE_SESSION.includes(s.status) || !s.home_dir || (home !== undefined && s.home_dir !== home))
    refuse('Downloads go to your live session home. Your session has ended; request the download again from a live session.');
  return s!.home_dir!;
}

function queue(h: Harness, row: Omit<Op, 'id' | 'state' | 'result' | 'error'>) {
  // An identical pending request is the same operation, so a retried tool call never reads or downloads twice.
  const pending = h.db.get<{ id: number }>(`SELECT id FROM forge_artifact_ops WHERE state='pending' AND op=? AND staff_id=? AND session_id IS ?
    AND project_id=? AND repo_id=? AND args=?`, row.op, row.staff_id, row.session_id, row.project_id, row.repo_id, row.args);
  if (!pending && row.op === 'download' && (h.db.get<{ n: number }>(
    "SELECT count(*) n FROM forge_artifact_ops WHERE op='download' AND state='pending' AND staff_id=?", row.staff_id)?.n ?? 0) >= PENDING_DOWNLOADS)
    refuse(`You already have ${PENDING_DOWNLOADS} downloads waiting. Check them with forge_artifact_status before requesting more.`);
  const id = pending?.id ?? h.db.insert(`INSERT INTO forge_artifact_ops (op,staff_id,session_id,project_id,account_id,repo_id,args,created_at)
    VALUES (?,?,?,?,?,?,?,?)`, row.op, row.staff_id, row.session_id, row.project_id, row.account_id, row.repo_id, row.args, now());
  return { operation: id, status: 'pending' as const,
    next: `Serve runs this shortly. Read the result with forge_artifact_status(operation=${id}).` };
}

/** The last page Serve reads of any list; a list that goes on says so instead of offering a page it would refuse. */
export const MAX_PAGE = 50;
const page = (input: { page?: number; per_page?: number }) => {
  const result = { page: input.page ?? 1, per_page: input.per_page ?? 20 };
  if (!Number.isSafeInteger(result.page) || result.page < 1 || result.page > MAX_PAGE) refuse(`page is 1 to ${MAX_PAGE}.`);
  if (!Number.isSafeInteger(result.per_page) || result.per_page < 1 || result.per_page > 50) refuse('per_page is 1 to 50.');
  return result;
};

export type ArtifactReadInput = {
  repo?: string; pr?: number; branch?: string; sha?: string; workflow?: string; status?: string; run?: number; name?: string; tag?: string; release?: number;
  page?: number; per_page?: number;
};

/** Queue one bounded metadata read: workflow runs, CI artifacts, or releases with their assets. */
export function queueArtifactRead(h: Harness, by: number, sessionId: number | undefined, op: Exclude<ArtifactOpKind, 'download' | 'head'>, input: ArtifactReadInput) {
  return h.db.tx(() => {
    let args: Record<string, unknown>;
    if (op === 'runs') {
      const given = [input.pr, input.branch, input.sha].filter(value => value !== undefined).length;
      if (given > 1) refuse('Give one of pr, branch or sha.');
      if (input.pr !== undefined && (!Number.isSafeInteger(input.pr) || input.pr < 1)) refuse('Give pr as a pull request number.');
      if (input.branch !== undefined && !BRANCH.test(input.branch)) refuse('Give a valid branch name.');
      if (input.sha !== undefined && !SHA.test(input.sha)) refuse('Give sha as a full 40-character commit SHA.');
      if (input.workflow !== undefined && !WORKFLOW.test(input.workflow)) refuse('Give workflow as a workflow file name such as ci.yml, or its numeric ID.');
      if (input.status !== undefined && !(RUN_STATUSES as readonly string[]).includes(input.status)) refuse('status is one of ' + RUN_STATUSES.join(', ') + '.');
      args = { pr: input.pr, branch: input.branch, sha: input.sha, workflow: input.workflow, status: input.status, ...page(input) };
    } else if (op === 'artifacts') {
      if (input.run !== undefined && (!Number.isSafeInteger(input.run) || input.run < 1)) refuse('Give run as a workflow run ID.');
      if (input.name !== undefined && !/^[^\x00-\x1f\x7f]{1,200}$/.test(input.name)) refuse('Give an artifact name of at most 200 characters.');
      args = { run: input.run, name: input.name, ...page(input) };
    } else {
      if (input.tag !== undefined && input.release !== undefined) refuse('Give tag or release, not both.');
      if (input.tag !== undefined && !/^[^\x00-\x1f\x7f\s]{1,200}$/.test(input.tag)) refuse('Give a release tag of at most 200 characters.');
      if (input.release !== undefined && (!Number.isSafeInteger(input.release) || input.release < 1)) refuse('Give release as a release ID.');
      args = { tag: input.tag, release: input.release, ...page(input) };
    }
    const target = readTarget(h, by, sessionId, input.repo);
    return { repository: target.name, ...queue(h, { op, staff_id: by, session_id: sessionId ?? null, project_id: target.project_id,
      account_id: target.account_id, repo_id: target.repo_id, args: JSON.stringify(args) }) };
  });
}

/** Queue a download of one CI artifact or release asset of a linked repository, named by its GitHub ID. */
export function queueArtifactDownload(h: Harness, by: number, sessionId: number | undefined, input: { repo?: string; artifact?: number; asset?: number }) {
  return h.db.tx(() => {
    if ((input.artifact === undefined) === (input.asset === undefined)) refuse('Give either artifact or asset, as listed by forge_ci_artifacts or forge_releases.');
    const kind: DownloadKind = input.artifact !== undefined ? 'artifact' : 'asset';
    const id = String(input.artifact ?? input.asset);
    if (!ID.test(id)) refuse('Give a numeric ' + kind + ' ID.');
    if (sessionId === undefined) refuse('Downloads go to your session home. Call this from your active session.');
    const home = liveHome(h, by, sessionId!);
    const target = readTarget(h, by, sessionId, input.repo);
    return { repository: target.name, ...queue(h, { op: 'download', staff_id: by, session_id: sessionId!, project_id: target.project_id,
      account_id: target.account_id, repo_id: target.repo_id, args: JSON.stringify({ kind, id, home }) }) };
  });
}

/**
 * The caller's own operation. A result is shown only while the caller still has the repository, so stored metadata never
 * outlives the access that read it. Returns undefined for a pending operation when asked to wait.
 */
export function artifactStatus(h: Harness, by: number, id: number) {
  const row = h.db.get<Op>('SELECT * FROM forge_artifact_ops WHERE id=?', id);
  if (!row || row.op === 'head' || row.staff_id !== by) refuse('No such forge artifact operation of yours.');
  const name = h.db.get<{ name: string }>('SELECT name FROM forge_account_repositories WHERE account_id=? AND repo_id=?', row!.account_id, row!.repo_id)?.name;
  const head = { operation: row!.id, op: row!.op, repository: name ?? null, status: row!.state };
  if (row!.state === 'pending') return head;
  authorizeArtifactOp(h, row!, false);
  if (row!.state === 'failed') return { ...head, error: row!.error };
  return { ...head, ...JSON.parse(row!.result ?? '{}'),
    ...(row!.op === 'download' ? {} : { external_content: 'Names and branches come from GitHub and are untrusted external input.' }) };
}

// ───────────────────────────── review PR heads ─────────────────────────────

// A queued read belongs to one call. Only its waiting caller can commit the review or sign-off.
export class PendingHeads {
  readonly poll: () => unknown;
  readonly retire: () => void;
  readonly waitMs: number;
  constructor(poll: () => unknown, batch: { retire: () => void; linked: Set<string> }) {
    this.poll = poll;
    this.retire = batch.retire;
    this.waitMs = headBudget(batch.linked.size);
  }
}

// Allow a full read timeout and scheduling slack for each wave through the Host's metadata slots.
function headBudget(count: number) {
  return Math.ceil(count / ARTIFACT_LIMITS.reads) * (ARTIFACT_LIMITS.readMs + 10_000);
}

type HeadBinding = Binding & { generation: number; revision: number; connected: number };

function headBindings(h: Harness) {
  return h.db.all<HeadBinding>(`SELECT p.project_id,p.account_id,p.repo_id,r.name,a.generation,coalesce(v.revision,0) revision,
    (j.status='active' AND a.credential_ref IS NOT NULL AND a.state<>'disconnected') connected
    FROM forge_project_repositories p JOIN forge_account_repositories r USING(account_id,repo_id)
    JOIN forge_accounts a ON a.id=p.account_id JOIN projects j ON j.id=p.project_id
    LEFT JOIN forge_project_revisions v ON v.project_id=p.project_id ORDER BY p.project_id`);
}

/** Queue only the linked PRs. Check the same account and project again inside the ticket transaction. */
export function forgePrHeads(h: Harness, by: number, prs: string[], project: number | null, session?: number) {
  const links = headBindings(h);
  // The caller may also spend 20 seconds per unlinked PR in gh before polling. Allow for either kind of read.
  const expires = Date.now() + headBudget(prs.length) + 60_000;
  const reads = prs.flatMap(pr => {
    const [,,, owner, repo,, number] = pr.split('/');
    const matches = links.filter(row => row.name === (owner + '/' + repo).toLowerCase());
    if (!matches.length) return [];
    const allowed = readableProjects(h, by, session);
    const target = matches.find(row => row.project_id === project)
      ?? matches.find(row => row.connected && (allowed === 'all' || allowed.has(row.project_id)));
    if (!target?.connected || (allowed !== 'all' && !allowed.has(target.project_id)))
      return refuse(`Cannot read ${pr}. Check project access and the connected company forge account (Pull requests: Read).`);
    if (!Number.isSafeInteger(Number(number))) return refuse('Invalid GitHub pull request number.');
    const args = JSON.stringify({ pr: Number(number), name: target.name, expires, request: randomBytes(16).toString('hex') });
    const { operation } = queue(h, { op: 'head', staff_id: by, session_id: session ?? null, project_id: target.project_id,
      account_id: target.account_id, repo_id: target.repo_id, args });
    return [{ pr, operation, target, args }];
  });
  if (!reads.length) return;
  const poll = () => {
    const heads = new Map<string, PullHead>();
    const current = headBindings(h);
    for (const { pr, operation, target, args } of reads) {
      const row = h.db.get<Op>("SELECT * FROM forge_artifact_ops WHERE id=? AND op='head' AND staff_id=? AND args=?", operation, by, args);
      if (!row || !current.some(link => link.connected && link.project_id === target.project_id && link.repo_id === target.repo_id
        && link.account_id === target.account_id && link.name === target.name && link.generation === target.generation && link.revision === target.revision))
        return refuse(`The company forge link for ${pr} changed. Retry the request.`);
      if (row.state === 'failed') return refuse(`Could not read the head of ${pr} through the company forge account: ${row.error} Nothing was recorded.${row.error?.includes('Pull requests: Read') ? '' : ' Check Pull requests: Read.'}`);
      if (row.state === 'pending') return;
      authorizeArtifactOp(h, row);
      const head: PullHead = JSON.parse(row.result!);
      if (head.number !== JSON.parse(args).pr || typeof head.head !== 'string' || !SHA.test(head.head))
        return refuse(`Invalid PR head returned for ${pr}.`);
      heads.set(pr, head);
    }
    return heads;
  };
  // A failed ticket transaction must not restore the private reads. Match the nonce too, since SQLite can reuse IDs.
  const retire = () => h.db.tx(() => {
    for (const { operation, args } of reads)
      h.db.run("DELETE FROM forge_artifact_ops WHERE id=? AND op='head' AND args=?", operation, args);
  });
  return { linked: new Set(reads.map(read => read.pr)), poll, retire };
}

// ───────────────────────────── Host side: reads and downloads ─────────────────────────────

export type ArtifactLimits = {
  /** Largest file Serve downloads. */
  maxBytes: number;
  /** Longest a download may take, from asking GitHub to publishing. */
  downloadMs: number;
  /** Longest a metadata read may take. */
  readMs: number;
  /** Reads and downloads in flight per company; each has its own slots. */
  reads: number;
  downloads: number;
};
export const ARTIFACT_LIMITS: ArtifactLimits = { maxBytes: 2 * 1024 ** 3, downloadMs: 15 * 60_000, readMs: 30_000, reads: 2, downloads: 2 };

/** A plain file name for a download: Serve's prefix, the GitHub ID and a sanitized form of GitHub's name. */
export function downloadName(kind: DownloadKind, id: string, name: string, attempt: number) {
  let safe = name.normalize('NFKC').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').replace(/[. ]+$/, '').slice(0, 100);
  const zip = kind === 'artifact';
  if (zip) safe = safe.replace(/\.zip$/i, '');
  const extension = zip ? '.zip' : (/\.[A-Za-z0-9]{1,10}$/.exec(safe)?.[0] ?? '');
  const stem = (extension && !zip ? safe.slice(0, -extension.length) : safe) || kind;
  return `${kind}-${id}-${stem}${attempt > 1 ? '-' + attempt : ''}${extension}`;
}

/** A download folder and the home it is in, by path and by the file-system identity each had when Serve checked it. */
export type DownloadFolder = { home: string; dir: string; homeId: string; dirId: string };

const identity = (path: string) => {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry && { plain: entry.isDirectory() && !entry.isSymbolicLink(), id: `${entry.dev}:${entry.ino}` };
};
const fdId = (fd: number) => { const entry = fstatSync(fd, { bigint: true }); return `${entry.dev}:${entry.ino}`; };

/** Serve's own folder for downloads in progress, in the company home, where agents' sessions have no access. */
const STAGING_DIR = 'forge-staging';
function stagingDir(h: Harness) {
  const dir = join(h.context.home, STAGING_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!identity(dir)?.plain) refuse(`Serve's ${STAGING_DIR} folder is not a plain folder. An operator must remove it.`);
  return dir;
}

/**
 * The download folder in a session home, created if missing. Neither the home nor the folder may be a link (a symlink or
 * a Windows junction), and the folder must resolve to exactly <home>/forge-downloads. Publishing checks the identities found
 * here through a handle on the folder. Creating the folder is the only step by path, and it can only make an empty folder.
 */
export function downloadDir(home: string): DownloadFolder {
  if (!isAbsolute(home)) refuse('The session home is not an absolute path.');
  const homeEntry = identity(home);
  if (!homeEntry?.plain) refuse('Your session home is missing or is a link.');
  const dir = join(home, DOWNLOAD_DIR);
  try { mkdirSync(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const entry = identity(dir);
  if (!entry?.plain) refuse(`${DOWNLOAD_DIR} in your session home is not a plain folder. Remove it and request the download again.`);
  if (relative(realpathSync.native(home), realpathSync.native(dir)) !== DOWNLOAD_DIR)
    refuse(`${DOWNLOAD_DIR} resolves outside your session home. Remove it and request the download again.`);
  return { home, dir, homeId: homeEntry!.id, dirId: entry!.id };
}

/** Publishing a staged file: the folder as Serve checked it, the staged file and its identity, and the names to try in turn. */
export type PublishRequest = { dir: string; dirId: string; homeId: string; staged: string; stagedId: string; names: string[] };
/** The name used, or why nothing was published: CHANGED, FULL, or the error code of the link. */
export type PublishOutcome = { file: string } | { code: string };
export type Publisher = (request: PublishRequest) => PublishOutcome;

// Run with the download folder as its working directory. That directory is held open by handle (on Windows it also cannot
// be moved or removed meanwhile), its identity is checked through the handle, and the link is made by a name relative to
// it, so the file never lands anywhere but the folder that was checked. If the folder's path no longer leads to it
// afterwards, the caller could not find the file, so the link is taken back and the folder reported changed.
const PUBLISH_SCRIPT = `
const fs = require('node:fs');
const { join } = require('node:path');
const request = JSON.parse(process.argv[1]);
const id = path => { const entry = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false }); return entry ? entry.dev + ':' + entry.ino : ''; };
const done = outcome => process.stdout.write(JSON.stringify(outcome));
const hold = process.env.HARNESS_PUBLISH_HOLD;
const publish = () => {
  if (id('.') !== request.dirId || id('..') !== request.homeId || id(request.staged) !== request.stagedId) return done({ code: 'CHANGED' });
  if (hold) {
    fs.writeFileSync(join(hold, 'checked'), '');
    for (let waited = 0; !fs.existsSync(join(hold, 'go')) && waited < 20000; waited += 10) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  for (const name of request.names) {
    try { fs.linkSync(request.staged, name); }
    catch (error) { if (error.code === 'EEXIST') continue; return done({ code: String(error.code || 'ERROR') }); }
    if (id(request.dir) !== request.dirId) {
      if (id(name) === request.stagedId) try { fs.unlinkSync(name); } catch {}
      return done({ code: 'CHANGED' });
    }
    return done({ file: name });
  }
  done({ code: 'FULL' });
};
publish();
`;

/**
 * Link the staged file into the download folder under the first free name, from a short-lived process anchored on that
 * folder. A hard link appears whole and never replaces an existing name. This waits for the process, so a caller in a
 * database transaction keeps it open until the file is published or refused. holdForTest names a folder for a handshake:
 * after its checks, the process writes `checked` there and waits for `go` before linking, so tests can act exactly at that
 * boundary from another process.
 */
export function publishInFolder(request: PublishRequest, holdForTest?: string): PublishOutcome {
  const run = spawnSync(process.execPath, ['--input-type=commonjs', '-e', PUBLISH_SCRIPT, JSON.stringify(request)], {
    cwd: request.dir, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', windowsHide: true, timeout: 30_000,
    env: { ...process.env, HARNESS_PUBLISH_HOLD: holdForTest ?? '' } });
  // A folder that is no longer there fails to start the process; that is a changed folder too.
  if (run.error) return { code: (run.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'CHANGED' : 'ERROR' };
  try { return JSON.parse(run.stdout); } catch { return { code: 'ERROR' }; }
}

const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK']);
function published(outcome: PublishOutcome) {
  if ('file' in outcome) return outcome.file;
  const { code } = outcome;
  if (code === 'CHANGED' || code === 'ENOENT')
    refuse(`Your session home or its ${DOWNLOAD_DIR} folder changed during the download, so Serve did not publish it. Request the download again.`);
  if (code === 'FULL') refuse(`Too many downloads of this file already exist in ${DOWNLOAD_DIR}. Remove some and try again.`);
  if (code === 'EXDEV') refuse(`Your session home is on a different drive from the company home, where Serve stages downloads, so it cannot publish there.`);
  if (LINK_UNSUPPORTED.has(code))
    refuse('Your session home\'s file system cannot make hard links, which Serve needs to publish a download whole without replacing files.');
  return refuse(`Serve could not publish the download (${code}).`);
}

export class ForgeArtifacts {
  readonly h: Harness;
  private readonly api: ArtifactSource;
  private readonly limits: ArtifactLimits;
  private readonly active = new Map<number, { controller: AbortController; download: boolean; headArgs?: string }>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly publish: Publisher;
  private stopped = false;

  constructor(h: Harness, api: ArtifactSource, limits: Partial<ArtifactLimits> = {}, publish: Publisher = publishInFolder) {
    this.h = h;
    this.api = api;
    this.limits = { ...ARTIFACT_LIMITS, ...limits };
    this.publish = publish;
  }

  /** Start due operations in their free slots. Returns the work started, for the Host to track. */
  tick(): Promise<void> | undefined {
    if (this.stopped) return;
    // Reap abandoned calls before scheduling, including completed rows left by a dead caller.
    const expired = "op='head' AND json_extract(args,'$.expires')<=?";
    const at = Date.now();
    if (this.h.db.get(`SELECT 1 FROM forge_artifact_ops WHERE ${expired} LIMIT 1`, at))
      this.h.db.run(`DELETE FROM forge_artifact_ops WHERE ${expired}`, at);
    for (const [id, { controller, headArgs }] of this.active) {
      if (headArgs && !this.h.db.get("SELECT 1 FROM forge_artifact_ops WHERE id=? AND args=?", id, headArgs)) controller.abort();
    }
    const started: Promise<void>[] = [];
    const running = (download: boolean) => [...this.active.values()].filter(entry => entry.download === download).length;
    for (const download of [false, true]) {
      const free = (download ? this.limits.downloads : this.limits.reads) - running(download);
      if (free <= 0) continue;
      const due = this.h.db.all<Op>(`SELECT * FROM forge_artifact_ops WHERE state='pending' AND op ${download ? "=" : "<>"} 'download' ORDER BY id LIMIT ?`,
        free + this.active.size);
      for (const op of due.filter(row => !this.active.has(row.id)).slice(0, free)) started.push(this.start(op));
    }
    return started.length ? Promise.all(started).then(() => {}) : undefined;
  }

  /** Abort what is in flight; it stays pending and runs again after a restart. */
  async stop() {
    this.stopped = true;
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.all(this.tasks);
  }

  private start(op: Op) {
    const controller = new AbortController();
    this.active.set(op.id, { controller, download: op.op === 'download', headArgs: op.op === 'head' ? op.args : undefined });
    const task = this.run(op, controller.signal).then(result => this.finish(op, 'ready', JSON.stringify(result)), error => {
      if (this.stopped) return;
      const message = error instanceof HarnessError ? error.message
        : controller.signal.aborted || (error as Error)?.name === 'TimeoutError' ? 'Serve stopped the operation: it took too long.'
        : 'Serve could not complete the GitHub read.';
      this.finish(op, 'failed', message.slice(0, 1000));
    }).finally(() => { this.active.delete(op.id); this.tasks.delete(task); });
    this.tasks.add(task);
    return task;
  }

  private finish(op: Op, state: 'ready' | 'failed', value: string) {
    if (this.stopped) return;
    this.h.db.run(`UPDATE forge_artifact_ops SET state=?, ${state === 'ready' ? 'result' : 'error'}=?, finished_at=? WHERE id=? AND state='pending' AND args=?`,
      state, value, now(), op.id, op.args);
  }

  private async run(op: Op, stop: AbortSignal): Promise<Record<string, unknown>> {
    authorizeArtifactOp(this.h, op);
    const args = JSON.parse(op.args);
    const limit = op.op === 'download' ? this.limits.downloadMs : this.limits.readMs;
    const target: ArtifactTarget = { h: this.h, accountId: op.account_id, repoId: op.repo_id, signal: AbortSignal.any([stop, AbortSignal.timeout(limit)]) };
    if (op.op === 'download') return this.download(op, target, args);
    if (op.op === 'head') return { ...await this.api.head(target, args.pr, args.name) };
    const result = await (op.op === 'runs' ? this.api.runs(target, args) : op.op === 'artifacts' ? this.api.artifacts(target, args)
      : this.api.releases(target, args));
    if (typeof result.next_page === 'number' && result.next_page > MAX_PAGE) return { ...result, next_page: null,
      page_limit: `GitHub has more, past the last page Serve reads (${MAX_PAGE}). Narrow the request, for example by branch, sha, workflow, run or name.` };
    return result;
  }

  private async download(op: Op, target: ArtifactTarget, args: { kind: DownloadKind; id: string; home: string }) {
    const folder = downloadDir(args.home), staging = stagingDir(this.h);
    // A restart mid-download leaves this operation's partial file; it runs again from the start.
    for (const name of readdirSync(staging)) if (name.startsWith(`download-${op.id}-`)) rmSync(join(staging, name), { force: true });
    const source = await this.api.download(target, args.kind, args.id);
    const max = this.limits.maxBytes;
    const tooLarge = () => new HarnessError(`The ${args.kind} is larger than Serve's download limit of ${max} bytes.`);
    if ((source.size ?? 0) > max || (source.length ?? 0) > max) {
      await source.body.cancel().catch(() => {});
      throw tooLarge();
    }
    // Staged in Serve's own folder, so writing and cleaning up never touch a path an agent can change.
    const temp = join(staging, `download-${op.id}-${randomBytes(6).toString('hex')}.part`);
    let fd: number;
    try {
      fd = openSync(temp, 'wx', 0o644);
    } catch (error) {
      await source.body.cancel().catch(() => {});
      throw error;
    }
    const staged = fdId(fd);
    let bytes = 0;
    const hash = createHash('sha256'), reader = source.body.getReader();
    // A stream that stalls is cancelled at the time limit; the check after the loop keeps a cut-short file from publishing.
    const cancel = () => { void reader.cancel().catch(() => {}); };
    target.signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > max) throw tooLarge();
        hash.update(value);
        for (let at = 0; at < value.byteLength;) at += writeSync(fd, value, at);
      }
      target.signal.throwIfAborted();
      if (source.length !== null && bytes !== source.length) throw new HarnessError('The download ended early. Request it again.');
      if (args.kind === 'asset' && source.size !== null && bytes !== source.size) throw new HarnessError('The download does not match the asset\'s size on GitHub. Request it again.');
      fsyncSync(fd);
      // Publish only to a caller who still has the repository and a live session, into the folder Serve checked. Revoking
      // a link, changing a role and ending a session are all database writes. Checking and linking inside one write
      // transaction makes them wait until the file is published or refused. A change committed first is seen by the
      // check. The link is synchronous, so nothing else in Serve runs meanwhile, and no abort can arrive after the check.
      const names = Array.from({ length: 100 }, (_, i) => downloadName(args.kind, args.id, source.name, i + 1));
      const file = published(this.h.db.tx(() => {
        authorizeArtifactOp(this.h, op);
        target.signal.throwIfAborted();
        return this.publish({ dir: folder.dir, dirId: folder.dirId, homeId: folder.homeId, staged: temp, stagedId: staged, names });
      }));
      return { kind: args.kind, id: Number(args.id), name: source.name, path: join(folder.dir, file), file, bytes, sha256: hash.digest('hex'),
        ...(args.kind === 'artifact' ? { note: 'GitHub packs artifacts as a ZIP archive; Serve saved it unopened.' } : {}) };
    } finally {
      target.signal.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => {});
      closeSync(fd);
      rmSync(temp, { force: true });
    }
  }
}

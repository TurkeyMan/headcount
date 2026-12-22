// Agents' reads of CI runs, artifacts and releases, and their downloads, through each company's own forge account against
// a simulated GitHub and storage: discovery by pull request, branch and SHA; 200, 302, 410, 403, 404 and rate limits;
// credentials stripped on redirect and signed URLs kept out of results; approved storage hosts only; files published
// atomically under new names in a plain session-home folder; byte, time and slot limits; revocation before publishing;
// the MCP wait; and two companies side by side, each through its own token.
import './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { setProjectForgeRepository, setVerifiedGithubToken } from '../src/forge-config.ts';
import { DOWNLOAD_DIR, ForgeArtifacts, downloadName, publishInFolder, type Publisher } from '../src/forge-artifacts.ts';
import { approvedStorage, GithubArtifacts } from '../src/github-artifacts.ts';
import { GithubForge } from '../src/github-forge.ts';
import { GithubTokenStore } from '../src/github-token-store.ts';
import { Harness } from '../src/harness.ts';
import { callTool, callToolContentWaiting } from '../src/tools.ts';
import { disposableHome } from './fixtures/disposable-home.ts';

const root = realpathSync.native(disposableHome('forge-artifacts-'));

/**
 * Another process acting while a publication is held at its boundary: once `checked` appears, it moves the download
 * folder and links an outside folder in its place, then tries to end the session without waiting for the database. It
 * records what happened in report.json and lets the publication go on.
 */
const ADVERSARY = `
const fs = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const [hold, dir, moved, outside, kind, dbPath, session] = process.argv.slice(1);
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (let i = 0; i < 2000 && !fs.existsSync(join(hold, 'checked')); i++) sleep(10);
const report = { checked: fs.existsSync(join(hold, 'checked')) };
try { fs.renameSync(dir, moved); report.moved = true; fs.symlinkSync(outside, dir, kind); }
catch (error) { report.moved = report.moved || false; report.code = error.code; }
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 0');
try { db.prepare("UPDATE sessions SET status='done' WHERE id=?").run(Number(session)); report.ended = true; }
catch (error) { report.ended = false; report.error = String(error.message); }
db.close();
fs.writeFileSync(join(hold, 'report.json'), JSON.stringify(report));
fs.writeFileSync(join(hold, 'go'), '');
`;
let count = 0;
const ok = (text: string) => console.log(`ok ${++count} - ${text}`);
const SECRET = 'sig=SIGNED0STORAGE0SECRET';
const SHA = (c: string) => c.repeat(40);
const ZIP = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('fixture zip payload'), Buffer.alloc(64, 7)]);

/** One repository's REST answers and its storage, for one company's token. */
class FakeGithub {
  readonly calls: { url: string; auth: string | null; accept: string | null }[] = [];
  status = new Map<string, number>();
  redirect = 'https://productionresultssa7.blob.core.windows.net/artifacts/{id}.zip?' + SECRET;
  assetRedirect = true;
  /** Storage bodies by artifact or asset ID; a function returns a stream the test controls. */
  bodies = new Map<string, Buffer | (() => ReadableStream<Uint8Array>)>();
  /** Holds GitHub's answer to an artifact download until the test lets it go. */
  zipGate?: Promise<void>;
  readonly name: string;
  readonly id: number;
  readonly token: string;
  constructor(name: string, id: number, token: string) { this.name = name; this.id = id; this.token = token; }
  private json(body: unknown, status = 200, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  }
  private bytes(id: string) {
    const body = this.bodies.get(id) ?? ZIP;
    return typeof body === 'function' ? new Response(body(), { status: 200 })
      : new Response(new Uint8Array(body), { status: 200, headers: { 'content-length': String(body.length) } });
  }
  fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers);
    this.calls.push({ url: url.href, auth: headers.get('authorization'), accept: headers.get('accept') });
    if (url.origin !== 'https://api.github.com') {
      assert.equal(headers.get('authorization'), null, 'no credential reaches storage');
      assert.equal(init?.redirect, 'manual', 'storage redirects are resolved by Serve');
      const id = /\/(\d+)\.(?:zip|bin)$/.exec(url.pathname)?.[1];
      assert.ok(url.search.includes(SECRET) && id);
      return this.status.has('storage') ? new Response('denied', { status: this.status.get('storage') }) : this.bytes(id!);
    }
    assert.equal(headers.get('authorization'), 'Bearer ' + this.token, 'each company reads with its own token');
    assert.equal(init?.redirect === 'manual' || init?.redirect === 'error', true);
    const p = url.pathname, base = '/repos/' + this.name;
    for (const [prefix, status] of this.status) if (p.startsWith(prefix)) {
      return status === 429 ? this.json({ message: 'rate' }, 429, { 'retry-after': '30' }) : this.json({ message: 'no' }, status);
    }
    if (p === '/repositories/' + this.id) return this.json({ id: this.id, full_name: this.name });
    if (p === base + '/pulls/7') return this.json({ number: 7, state: 'open', head: { sha: SHA('a'), ref: 'feature' }, base: { repo: { id: this.id } } });
    if (p === base + '/actions/runs' || p === base + '/actions/workflows/ci.yml/runs') {
      const sha = url.searchParams.get('head_sha'), branch = url.searchParams.get('branch');
      const runs = [{ id: 11, name: 'CI', path: '.github/workflows/ci.yml', workflow_id: 3, event: 'pull_request', status: 'completed', conclusion: 'success',
        head_sha: SHA('a'), head_branch: 'feature', run_number: 4, run_attempt: 1, html_url: `https://github.com/${this.name}/actions/runs/11`,
        created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:10:00Z', repository: { id: this.id } },
      { id: 12, name: 'CI', path: '.github/workflows/ci.yml', workflow_id: 3, event: 'push', status: 'completed', conclusion: 'failure',
        head_sha: SHA('b'), head_branch: 'master', run_number: 5, run_attempt: 2, html_url: `https://github.com/${this.name}/actions/runs/12`,
        created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:10:00Z', repository: { id: this.id } }]
        .filter(run => (!sha || run.head_sha === sha) && (!branch || run.head_branch === branch));
      const page = Number(url.searchParams.get('page'));
      return this.json({ total_count: runs.length, workflow_runs: runs }, 200,
        !sha && !branch ? { link: `<https://api.github.com${base}/actions/runs?page=${page + 1}>; rel="next"` } : {});
    }
    if (p === base + '/actions/runs/11/artifacts' || p === base + '/actions/artifacts')
      return this.json({ total_count: 1, artifacts: [{ id: 21, name: 'build output', size_in_bytes: ZIP.length, expired: false,
        created_at: '2026-12-01T00:10:00Z', expires_at: '2027-03-01T00:00:00Z', archive_download_url: `https://api.github.com${base}/actions/artifacts/21/zip`,
        workflow_run: { id: 11, repository_id: this.id, head_sha: SHA('a'), head_branch: 'feature' } }] });
    let m = /^\/repos\/[^/]+\/[^/]+\/actions\/artifacts\/(\d+)(\/zip)?$/.exec(p);
    if (m) {
      const id = m[1];
      if (!m[2]) return this.json({ id: Number(id), name: id === '22' ? 'old' : 'build output', size_in_bytes: ZIP.length, expired: id === '22',
        workflow_run: { id: 11, repository_id: this.id } });
      await this.zipGate;
      return id === '23' ? this.json({ message: 'Gone' }, 410) : new Response(null, { status: 302, headers: { location: this.redirect.replace('{id}', id) } });
    }
    const release = (tag: string, id: number) => ({ id, tag_name: tag, name: 'Release ' + tag, draft: false, prerelease: false, target_commitish: 'master',
      published_at: '2026-12-03T00:00:00Z', html_url: `https://github.com/${this.name}/releases/tag/${tag}`,
      assets: [{ id: 31, name: 'tool.exe', size: ZIP.length, content_type: 'application/octet-stream', state: 'uploaded', updated_at: '2026-12-03T00:00:00Z',
        browser_download_url: `https://github.com/${this.name}/releases/download/${tag}/tool.exe` }] });
    if (p === base + '/releases') return this.json([release('v2', 41), release('v1', 40)]);
    if (p === base + '/releases/tags/v1') return this.json(release('v1', 40));
    // A release with 120 assets: GitHub lists them all with the release; Serve shows 100 and pages through the rest.
    const many = Array.from({ length: 120 }, (_, i) => ({ id: 1000 + i, name: `part-${i}.bin`, size: 1, content_type: 'application/octet-stream',
      state: 'uploaded', updated_at: '2026-12-03T00:00:00Z' }));
    if (p === base + '/releases/tags/v3') return this.json({ ...release('v3', 42), assets: many });
    if (p === base + '/releases/42/assets') {
      const size = Number(url.searchParams.get('per_page')), page = Number(url.searchParams.get('page'));
      const slice = many.slice((page - 1) * size, page * size);
      return this.json(slice, 200, page * size < many.length ? { link: `<https://api.github.com${base}/releases/42/assets?page=${page + 1}>; rel="next"` } : {});
    }
    m = /^\/repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/.exec(p);
    if (m) {
      if (headers.get('accept') !== 'application/octet-stream') return this.json({ id: Number(m[1]), name: 'tool.exe', size: ZIP.length,
        url: `https://api.github.com${base}/releases/assets/${m[1]}` });
      return this.assetRedirect ? new Response(null, { status: 302, headers: { location: `https://objects.githubusercontent.com/assets/${m[1]}.bin?${SECRET}` } })
        : this.bytes(m[1]);
    }
    return this.json({ message: 'Not Found' }, 404);
  };
}

const opened: Harness[] = [];
/** A company with one linked repository, an agent with a live session, and its own forge and artifact runner. */
function company(id: string, repo: { name: string; id: number }, store: GithubTokenStore, limits = {},
  publish?: Publisher) {
  const context = new CompanyContext(join(root, id), id);
  const h = new Harness(new DB(context));
  opened.push(h);
  const owner = h.hire({ handle: 'owner', kind: 'human' }).id;
  h.defineProject({ by: owner, slug: 'app', name: 'App' });
  h.defineProject({ by: owner, slug: 'web', name: 'Web' });
  h.definePosition({ slug: 'app-coder', title: 'App coder', project: 'app' });
  h.definePosition({ slug: 'web-coder', title: 'Web coder', project: 'web' });
  const coder = h.hire({ handle: 'coder', kind: 'agent' }).id, webby = h.hire({ handle: 'webby', kind: 'agent' }).id;
  h.seat(coder, 'app-coder');
  h.seat(webby, 'web-coder');
  const token = 'github_pat_' + id + '0Fixture0Token0Never0Persisted';
  const ref = 'github-pat:' + randomUUID();
  store.write(id, ref, token);
  const account = setVerifiedGithubToken(h, owner, { installation_id: randomUUID(), credential_ref: ref,
    repositories: [{ name: repo.name, id: String(repo.id), base: 'master' }] }, { id: '5', login: 'octo', label: null }).accounts[0];
  // Read-only links are enough for every read and download.
  setProjectForgeRepository(h, owner, { project: 'app', account_id: account.id, repository_id: String(repo.id), base: 'master', access: 'read_only' });
  const github = new FakeGithub(repo.name, repo.id, token);
  const forge = new GithubForge(h, undefined, github.fetch as typeof fetch, Date.now, store);
  const artifacts = new ForgeArtifacts(h, new GithubArtifacts(forge, github.fetch as typeof fetch), limits, publish);
  const session = (staff: number, handle: string) => {
    const home = join(context.homesDir, `S-${staff}-${handle}`);
    mkdirSync(home, { recursive: true });
    const sid = h.db.insert("INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at) VALUES (?,'idle',?,datetime('now'),datetime('now'))", staff, home);
    return { id: sid, home, staff, ctx: { h, staffId: staff, sessionId: sid, home },
      call: (name: string, args: unknown) => JSON.parse(callTool({ h, staffId: staff, sessionId: sid }, name, args)) };
  };
  /** Run the Host side until the operation finishes, then read it as the caller. */
  const settle = async (s: ReturnType<typeof session>, queued: { operation: number; status: string }) => {
    assert.equal(queued.status, 'pending');
    for (let i = 0; i < 50 && h.db.get("SELECT 1 FROM forge_artifact_ops WHERE id=? AND state='pending'", queued.operation); i++)
      await (artifacts.tick() ?? new Promise(resolve => setTimeout(resolve, 5)));
    return s.call('forge_artifact_status', { operation: queued.operation });
  };
  return { h, owner, coder, webby, account, github, artifacts, session, settle, context };
}

const store = new GithubTokenStore(join(root, 'tokens'));
const a = company('alpha', { name: 'acme/app', id: 101 }, store, { maxBytes: 4096 });
const b = company('beta', { name: 'beta/tool', id: 202 }, store);
const me = a.session(a.coder, 'coder'), web = a.session(a.webby, 'webby');
try {
  // ── access and arguments ──
  assert.throws(() => web.call('forge_ci_runs', { repo: 'acme/app' }), /not a GitHub repository linked to a project you can read/);
  assert.throws(() => web.call('forge_ci_runs', {}), /Name the repository/);
  assert.throws(() => me.call('forge_ci_runs', { pr: 7, branch: 'master' }), /one of pr, branch or sha/);
  assert.throws(() => me.call('forge_ci_runs', { sha: 'abc' }), /40-character/);
  assert.throws(() => me.call('forge_ci_runs', { branch: '../x' }), /valid branch/);
  assert.throws(() => me.call('forge_ci_runs', { workflow: '../../x' }), /workflow file name/);
  assert.throws(() => me.call('forge_artifact_download', { artifact: 1, asset: 2 }), /either artifact or asset/);
  assert.throws(() => callTool({ h: a.h, staffId: a.coder }, 'forge_artifact_download', { artifact: 21 }), /session home/);
  assert.throws(() => me.call('forge_ci_runs', { repo: 'beta/tool' }), /not a GitHub repository linked/, 'another company\'s repository is unknown here');
  ok('only linked repositories of projects the caller reads, with validated discovery arguments');

  // ── run discovery ──
  const byPr = await a.settle(me, me.call('forge_ci_runs', { pr: 7 }));
  assert.equal(byPr.status, 'ready', byPr.error);
  assert.equal(byPr.repository, 'acme/app');
  assert.equal(byPr.resolved_sha, SHA('a'));
  assert.deepEqual(byPr.pull_request, { number: 7, head_sha: SHA('a'), head_branch: 'feature', state: 'open' });
  assert.deepEqual(byPr.runs.map((run: any) => [run.run_id, run.head_sha, run.workflow, run.event, run.conclusion]), [[11, SHA('a'), 'CI', 'pull_request', 'success']]);
  assert.match(byPr.external_content, /untrusted/);
  const byBranch = await a.settle(me, me.call('forge_ci_runs', { branch: 'master', workflow: 'ci.yml' }));
  assert.deepEqual(byBranch.runs.map((run: any) => [run.run_id, run.head_branch, run.run_attempt]), [[12, 'master', 2]]);
  const bySha = await a.settle(me, me.call('forge_ci_runs', { sha: SHA('b') }));
  assert.equal(bySha.resolved_sha, SHA('b'));
  assert.deepEqual(bySha.runs.map((run: any) => run.run_id), [12]);
  const all = await a.settle(me, me.call('forge_ci_runs', { per_page: 5 }));
  assert.equal(all.next_page, 2);
  assert.ok(a.github.calls.some(call => call.url.includes('/actions/workflows/ci.yml/runs?') && call.url.includes('branch=master')));
  ok('workflow runs by pull request head, branch with workflow, and exact SHA, with run ID, SHA, workflow, event and conclusion');

  const artifacts = await a.settle(me, me.call('forge_ci_artifacts', { run: 11 }));
  assert.deepEqual(artifacts.artifacts.map((item: any) => [item.artifact_id, item.name, item.size_bytes, item.run_id, item.head_sha]),
    [[21, 'build output', ZIP.length, 11, SHA('a')]]);
  assert.ok(!JSON.stringify(artifacts).includes('archive_download_url'));
  const releases = await a.settle(me, me.call('forge_releases', {}));
  assert.deepEqual(releases.releases.map((r: any) => [r.release_id, r.tag, r.assets[0].asset_id]), [[41, 'v2', 31], [40, 'v1', 31]]);
  const tagged = await a.settle(me, me.call('forge_releases', { tag: 'v1' }));
  assert.equal(tagged.release.tag, 'v1');
  ok('artifacts of a run and releases with their assets, listed without download links');

  // Pages continue to the last one Serve reads, which says the list goes on instead of offering a page Serve would refuse.
  assert.equal((await a.settle(me, me.call('forge_ci_runs', { page: 49 }))).next_page, 50);
  const last = await a.settle(me, me.call('forge_ci_runs', { page: 50 }));
  assert.equal(last.next_page, null);
  assert.match(last.page_limit, /past the last page Serve reads \(50\)/);
  assert.throws(() => me.call('forge_ci_runs', { page: 51 }), /page: Too big/);
  // A release with more assets than are listed with it says how to read the rest, page by page to the end.
  const big = (await a.settle(me, me.call('forge_releases', { tag: 'v3' }))).release;
  assert.equal(big.assets.length, 100);
  assert.deepEqual(big.more_assets, { release: 42, per_page: 50, page: 3 });
  const middle = await a.settle(me, me.call('forge_releases', { release: 42, per_page: 50, page: 2 }));
  assert.deepEqual([middle.assets[0].asset_id, middle.assets.length, middle.next_page], [1050, 50, 3]);
  const rest = await a.settle(me, me.call('forge_releases', big.more_assets));
  assert.deepEqual([rest.assets[0].asset_id, rest.assets.at(-1).asset_id, rest.next_page], [1100, 1119, null]);
  assert.throws(() => me.call('forge_releases', { tag: 'v3', release: 42 }), /tag or release/);
  ok('pages stop at Serve\'s last page with a note, and every asset of a large release can be paged through');

  // ── the MCP wait ──
  const ticking = setInterval(() => { void a.artifacts.tick(); }, 10);
  try {
    const content = await callToolContentWaiting(me.ctx, 'forge_ci_artifacts', { name: 'build output' }, 5_000, 10);
    const answered = JSON.parse((content[0] as { text: string }).text);
    assert.equal(answered.status, 'ready');
    assert.equal(answered.artifacts[0].artifact_id, 21);
  } finally { clearInterval(ticking); }
  const late = JSON.parse(((await callToolContentWaiting(me.ctx, 'forge_releases', { tag: 'v1', page: 2 }, 50, 10))[0] as { text: string }).text);
  assert.equal(late.status, 'pending');
  assert.match(late.next, new RegExp(`forge_artifact_status\\(operation=${late.operation}\\)`));
  assert.equal(me.call('forge_releases', { tag: 'v1', page: 2 }).operation, late.operation, 'a retry is the same operation');
  assert.equal((await a.settle(me, late)).status, 'ready');
  assert.equal(JSON.parse(callTool(me.ctx, 'forge_ci_artifacts', { run: 11, page: 3 })).status, 'pending', 'CLI and web get the two-step form');
  ok('MCP callers get the answer within the call, or the same operation when the wait runs out');

  // ── downloads ──
  const dir = join(me.home, DOWNLOAD_DIR);
  const first = await a.settle(me, me.call('forge_artifact_download', { artifact: 21 }));
  assert.equal(first.status, 'ready', first.error);
  assert.equal(first.file, 'artifact-21-build_output.zip');
  assert.equal(first.path, join(dir, first.file));
  assert.deepEqual(readFileSync(first.path), ZIP, 'the ZIP is saved unopened');
  assert.equal(first.sha256, createHash('sha256').update(ZIP).digest('hex'));
  assert.equal(first.bytes, ZIP.length);
  const storageCall = a.github.calls.find(call => call.url.startsWith('https://productionresultssa7.blob.core.windows.net/'))!;
  assert.equal(storageCall.auth, null);
  const stored = a.h.db.all<{ result: string | null; error: string | null; args: string }>('SELECT result,error,args FROM forge_artifact_ops');
  assert.ok(!JSON.stringify(stored).includes(SECRET) && !JSON.stringify(first).includes(SECRET), 'signed URLs never reach results');
  assert.ok(!JSON.stringify(stored).includes('blob.core.windows.net'));
  writeFileSync(join(dir, 'artifact-21-build_output-2.zip'), 'mine');
  const second = await a.settle(me, me.call('forge_artifact_download', { artifact: 21 }));
  assert.equal(second.file, 'artifact-21-build_output-3.zip');
  assert.equal(readFileSync(join(dir, 'artifact-21-build_output-2.zip'), 'utf8'), 'mine', 'an existing file is never overwritten');
  assert.deepEqual(readFileSync(first.path), ZIP);
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.part')), [], 'no partial files remain');
  ok('an artifact redirect is followed to storage without credentials and published as a new file, ZIP intact');

  const redirected = await a.settle(me, me.call('forge_artifact_download', { asset: 31 }));
  assert.equal(redirected.file, 'asset-31-tool.exe');
  a.github.assetRedirect = false;
  const direct = await a.settle(me, me.call('forge_artifact_download', { asset: 31 }));
  assert.equal(direct.file, 'asset-31-tool-2.exe');
  assert.deepEqual(readFileSync(direct.path), ZIP);
  ok('release assets download from a 302 to storage and from a direct 200');

  const failed = async (args: object, pattern: RegExp, s = me) => {
    const result = await a.settle(s, s.call('forge_artifact_download', args));
    assert.equal(result.status, 'failed');
    assert.match(result.error, pattern);
    assert.ok(!result.error.includes(SECRET) && !/https?:\/\/\S*(blob|evil|objects)/.test(result.error), 'no location in errors');
    return result;
  };
  const files = () => readdirSync(dir).sort();
  const before = files();
  await failed({ artifact: 22 }, /expired/);
  await failed({ artifact: 23 }, /expired/);
  a.github.redirect = 'https://evil.example/{id}.zip?' + SECRET;
  await failed({ artifact: 21 }, /unapproved storage host/);
  a.github.redirect = 'http://productionresultssa7.blob.core.windows.net/{id}.zip?' + SECRET;
  await failed({ artifact: 21 }, /non-HTTPS/);
  assert.ok(!a.github.calls.some(call => call.url.startsWith('https://evil.example') || call.url.startsWith('http:')), 'unapproved locations are never requested');
  a.github.redirect = 'https://productionresultssa7.blob.core.windows.net/artifacts/{id}.zip?' + SECRET;
  a.github.status.set('storage', 403);
  await failed({ artifact: 21 }, /storage host refused the download \(403\).*request the download again/);
  a.github.status.clear();
  a.github.status.set('/repos/acme/app/actions/artifacts', 403);
  await failed({ artifact: 21 }, /denied access \(403\).*Actions: Read/);
  a.github.status.set('/repos/acme/app/releases', 404);
  await failed({ asset: 31 }, /unavailable \(404\).*Contents: Read/);
  a.github.status.set('/repos/acme/app/actions/artifacts', 429);
  await failed({ artifact: 21 }, /rate limited/);
  a.github.status.clear();
  a.github.status.set('/repos/acme/app/actions/runs', 404);
  const missing = await a.settle(me, me.call('forge_ci_runs', { branch: 'gone' }));
  assert.match(missing.error, /unavailable \(404\).*Actions: Read/);
  a.github.status.clear();
  assert.deepEqual(files(), before, 'refused downloads leave nothing behind');
  ok('expired (410), unapproved or plain-HTTP redirects, storage refusals, 403/404 with the permission to check, and rate limits');

  a.github.bodies.set('21', Buffer.alloc(5000, 1));
  await failed({ artifact: 21 }, /larger than Serve's download limit/);
  a.github.bodies.set('21', () => new ReadableStream({ start(controller) {
    for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(1000));
    controller.close();
  } }));
  await failed({ artifact: 21 }, /larger than Serve's download limit/);
  a.github.bodies.delete('21');
  assert.deepEqual(files(), before);
  ok('the byte limit holds whether or not GitHub announces the size');

  // A download folder that is a link (a junction on Windows) is refused, and nothing is written through it.
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const linkedHome = a.session(a.coder, 'linked');
  symlinkSync(outside, join(linkedHome.home, DOWNLOAD_DIR), process.platform === 'win32' ? 'junction' : 'dir');
  await failed({ artifact: 21 }, /not a plain folder/, linkedHome);
  assert.deepEqual(readdirSync(outside), []);
  ok('a symlinked or junctioned download folder is refused without writing through it');

  // Revocation while the bytes stream: nothing is published.
  let release!: () => void;
  const gated = () => new ReadableStream<Uint8Array>({ async start(controller) {
    controller.enqueue(new Uint8Array(10));
    await new Promise<void>(resolve => { release = resolve; });
    controller.close();
  } });
  const runUntilStreaming = async (queued: { operation: number }) => {
    const work = a.artifacts.tick();
    for (let i = 0; i < 200 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5));
    return { work, queued };
  };
  a.github.bodies.set('21', gated);
  const revoked = await runUntilStreaming(me.call('forge_artifact_download', { artifact: 21 }));
  // While a download holds its slot, metadata reads still run.
  const quick = me.call('forge_releases', { tag: 'v1', per_page: 3 });
  await a.artifacts.tick();
  assert.equal(me.call('forge_artifact_status', { operation: quick.operation }).status, 'ready', 'reads never wait behind downloads');
  const app = a.h.db.get<{ id: number }>("SELECT id FROM projects WHERE slug='app'")!.id;
  a.h.db.run('UPDATE forge_project_repositories SET project_id=(SELECT id FROM projects WHERE slug=\'web\') WHERE project_id=?', app);
  release();
  await revoked.work;
  const row = a.h.db.get<{ state: string; error: string }>('SELECT state,error FROM forge_artifact_ops WHERE id=?', revoked.queued.operation)!;
  assert.equal(row.state, 'failed');
  assert.match(row.error, /no longer cover|no longer links/);
  assert.throws(() => me.call('forge_artifact_status', { operation: quick.operation }), /no longer cover|no longer links/, 'stored metadata needs current access');
  a.h.db.run('UPDATE forge_project_repositories SET project_id=?', app);
  release = undefined!;
  const ended = await runUntilStreaming(me.call('forge_artifact_download', { artifact: 21 }));
  a.h.db.run("UPDATE sessions SET status='done' WHERE id=?", me.id);
  release();
  await ended.work;
  assert.match(a.h.db.get<{ error: string }>('SELECT error FROM forge_artifact_ops WHERE id=?', ended.queued.operation)!.error, /session has ended/);
  a.h.db.run("UPDATE sessions SET status='idle' WHERE id=?", me.id);
  a.github.bodies.delete('21');
  assert.deepEqual(files(), before);
  ok('a revoked project link or an ended session refuses publishing, and stored results need current access');

  // The folder is replaced while GitHub answers: Serve checks its identity again and writes nothing, here or anywhere.
  const swapped = async (swap: () => void) => {
    let open!: () => void;
    a.github.zipGate = new Promise(resolve => { open = resolve; });
    const queued = me.call('forge_artifact_download', { artifact: 21 });
    const work = a.artifacts.tick();
    for (let i = 0; i < 200 && !a.github.calls.some(call => call.url.endsWith('/actions/artifacts/21/zip') && !seen.has(call)); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    for (const call of a.github.calls) seen.add(call);
    swap();
    open();
    a.github.zipGate = undefined;
    await work;
    return a.h.db.get<{ state: string; error: string }>('SELECT state,error FROM forge_artifact_ops WHERE id=?', queued.operation)!;
  };
  const seen = new Set<object>(), staging = join(a.context.home, 'forge-staging');
  const moved = join(me.home, 'moved-downloads'), elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  let swap = await swapped(() => { renameSync(dir, moved); mkdirSync(dir); });
  assert.equal(swap.state, 'failed');
  assert.match(swap.error, /changed during the download/);
  assert.deepEqual(readdirSync(dir), [], 'nothing in the replacement folder');
  assert.deepEqual(readdirSync(moved).sort(), before, 'nothing new in the folder Serve checked, wherever it moved');
  rmSync(dir, { recursive: true });
  renameSync(moved, dir);
  swap = await swapped(() => { renameSync(dir, moved); symlinkSync(elsewhere, dir, process.platform === 'win32' ? 'junction' : 'dir'); });
  assert.match(swap.error, /changed during the download/);
  assert.deepEqual(readdirSync(elsewhere), [], 'nothing is written through a link put in its place');
  // Remove the link itself, never what it points to.
  if (process.platform === 'win32') rmdirSync(dir); else unlinkSync(dir);
  renameSync(moved, dir);
  // Replaced while the bytes stream: they go to Serve's own staging folder, so the session home holds nothing to move
  // with them, and the replacement is found when publishing.
  release = undefined!;
  a.github.bodies.set('21', gated);
  const streaming = await runUntilStreaming(me.call('forge_artifact_download', { artifact: 21 }));
  assert.deepEqual(files(), before, 'nothing is written in the session home while streaming');
  assert.equal(readdirSync(staging).length, 1, 'the bytes stream into the staging folder');
  renameSync(dir, moved);
  symlinkSync(elsewhere, dir, process.platform === 'win32' ? 'junction' : 'dir');
  release();
  await streaming.work;
  a.github.bodies.delete('21');
  const midStream = a.h.db.get<{ state: string; error: string }>('SELECT state,error FROM forge_artifact_ops WHERE id=?', streaming.queued.operation)!;
  assert.equal(midStream.state, 'failed');
  assert.match(midStream.error, /changed during the download/);
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.deepEqual(readdirSync(moved).sort(), before);
  if (process.platform === 'win32') rmdirSync(dir); else unlinkSync(dir);
  renameSync(moved, dir);
  assert.deepEqual(files(), before);
  assert.deepEqual(readdirSync(staging), [], 'staged files are removed, from Serve\'s own folder only');
  ok('a download folder replaced by another folder or a link during the download is detected, and nothing is published');

  // Another process acts at the publishing boundary itself: after the publishing process's last check and right before its
  // link. It moves the download folder, puts a link to an outside folder in its place, and tries to end the caller's
  // session, all through a real download.
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
  const holdDir = join(root, 'hold'), outsideHeld = join(root, 'outside-held');
  mkdirSync(holdDir);
  mkdirSync(outsideHeld);
  const held = company('held', { name: 'acme/held', id: 505 }, store, {}, request => publishInFolder(request, holdDir));
  const heldSession = held.session(held.coder, 'coder');
  const heldDir = join(heldSession.home, DOWNLOAD_DIR), heldMoved = join(heldSession.home, 'moved');
  const adversary = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=commonjs', '-e', ADVERSARY, holdDir, heldDir, heldMoved, outsideHeld, linkKind,
    held.context.dbPath, String(heldSession.id)], { stdio: 'inherit' });
  const adversaryDone = new Promise(resolve => adversary.once('exit', resolve));
  const atBoundary = await held.settle(heldSession, heldSession.call('forge_artifact_download', { artifact: 21 }));
  await adversaryDone;
  const acted = JSON.parse(readFileSync(join(holdDir, 'report.json'), 'utf8'));
  console.log(`# at the link, moving the folder ${acted.moved ? 'succeeded' : `was refused by the OS (${acted.code})`}; ending the session: ${acted.ended ? 'took effect' : acted.error}`);
  assert.equal(acted.checked, true, 'the adversary acted at the boundary');
  assert.equal(acted.ended, false, 'a session end waits until publication is decided');
  assert.match(acted.error, /locked|busy/i);
  assert.deepEqual(readdirSync(outsideHeld), [], 'nothing is linked through the path that was changed');
  if (acted.moved) {
    // The path the caller would be given no longer leads to the file, so it is taken back and the download refused.
    assert.equal(atBoundary.status, 'failed');
    assert.match(atBoundary.error, /changed during the download/);
    assert.deepEqual(readdirSync(heldMoved), [], 'the file is taken back from the moved folder');
  } else {
    assert.equal(atBoundary.status, 'ready', atBoundary.error);
    assert.equal(atBoundary.path, join(heldDir, atBoundary.file), 'the reported path holds the download');
    assert.deepEqual(readFileSync(atBoundary.path), ZIP);
  }
  // Once publication is decided, the session end goes through.
  held.h.db.run("UPDATE sessions SET status='done' WHERE id=?", heldSession.id);
  ok('at the moment of linking, a moved folder never receives the download through the changed path, and a session end waits for the decision');

  // The publishing process, directly: a folder replaced before its check is refused through its handle, and an existing
  // name is never replaced.
  const boundary = join(root, 'boundary'), bHome = join(boundary, 'home'), bDir = join(bHome, DOWNLOAD_DIR);
  mkdirSync(bDir, { recursive: true });
  const stagedFile = join(boundary, 'staged.part');
  writeFileSync(stagedFile, ZIP);
  const idOf = (path: string) => { const entry = lstatSync(path, { bigint: true }); return `${entry.dev}:${entry.ino}`; };
  const request = { dir: bDir, dirId: idOf(bDir), homeId: idOf(bHome), staged: stagedFile, stagedId: idOf(stagedFile), names: ['artifact-9-x.zip'] };
  assert.deepEqual(publishInFolder(request), { file: 'artifact-9-x.zip' });
  assert.deepEqual(publishInFolder(request), { code: 'FULL' }, 'an existing name is never replaced');
  const bMoved = join(bHome, 'moved'), bElsewhere = join(boundary, 'elsewhere');
  mkdirSync(bElsewhere);
  renameSync(bDir, bMoved);
  symlinkSync(bElsewhere, bDir, linkKind);
  assert.deepEqual(publishInFolder({ ...request, names: ['artifact-9-y.zip'] }), { code: 'CHANGED' });
  assert.deepEqual(readdirSync(bElsewhere), []);
  assert.deepEqual(readdirSync(bMoved), ['artifact-9-x.zip']);
  ok('the publishing process refuses a replaced folder through its handle and never replaces a name');

  // Without hard links there is no way to publish whole and without replacing, so Serve refuses rather than copy.
  const noLinks = company('nolinks', { name: 'acme/nolinks', id: 404 }, store, {}, () => ({ code: 'EPERM' }));
  const noLinkSession = noLinks.session(noLinks.coder, 'coder');
  const refusedPublish = await noLinks.settle(noLinkSession, noLinkSession.call('forge_artifact_download', { artifact: 21 }));
  assert.equal(refusedPublish.status, 'failed');
  assert.match(refusedPublish.error, /cannot make hard links/);
  assert.deepEqual(readdirSync(join(noLinkSession.home, DOWNLOAD_DIR)), [], 'no copy, no partial file');
  ok('publishing needs hard links and never falls back to a copy');

  // A stalled download runs out of time and leaves no file.
  const slow = company('slow', { name: 'acme/slow', id: 303 }, store, { downloadMs: 100 });
  const slowSession = slow.session(slow.coder, 'coder');
  slow.github.bodies.set('21', () => new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1)); } }));
  // Timeout signals do not hold the process open; Serve's Host timer does, and this one stands in for it.
  const alive = setInterval(() => {}, 20);
  const timedOut = await slow.settle(slowSession, slowSession.call('forge_artifact_download', { artifact: 21 })).finally(() => clearInterval(alive));
  assert.equal(timedOut.status, 'failed');
  assert.match(timedOut.error, /took too long/);
  assert.deepEqual(readdirSync(join(slowSession.home, DOWNLOAD_DIR)), []);
  ok('the time limit stops a stalled download and removes its partial file');

  // Status belongs to the caller; a stopped runner leaves work pending for the next start.
  assert.throws(() => web.call('forge_artifact_status', { operation: first.operation }), /No such forge artifact operation of yours/);
  const queued = me.call('forge_releases', { page: 9 });
  await a.artifacts.stop();
  assert.equal(a.artifacts.tick(), undefined);
  assert.equal(me.call('forge_artifact_status', { operation: queued.operation }).status, 'pending');
  ok('status is caller-scoped, and stopping leaves queued work pending');

  // ── a second company, the same tools through its own account ──
  const theirs = b.session(b.coder, 'coder');
  assert.throws(() => theirs.call('forge_ci_runs', { repo: 'acme/app' }), /not a GitHub repository linked/);
  const runs = await b.settle(theirs, theirs.call('forge_ci_runs', { pr: 7 }));
  assert.equal(runs.repository, 'beta/tool');
  assert.equal(runs.resolved_sha, SHA('a'));
  const download = await b.settle(theirs, theirs.call('forge_artifact_download', { artifact: 21 }));
  assert.equal(download.path, join(theirs.home, DOWNLOAD_DIR, 'artifact-21-build_output.zip'));
  assert.ok(b.github.calls.length && b.github.calls.every(call => !call.auth || call.auth === 'Bearer ' + b.github.token));
  assert.ok(a.github.calls.every(call => !call.url.includes('/beta/')));
  ok('a second company reads and downloads through its own account and token, and never another company\'s');

  // ── helpers ──
  assert.equal(downloadName('artifact', '5', '../../evil name.zip', 1), 'artifact-5-evil_name.zip');
  assert.equal(downloadName('asset', '6', 'CON', 2), 'asset-6-CON-2');
  assert.equal(downloadName('asset', '7', '...', 1), 'asset-7-asset');
  for (const [url, allowed] of [['https://objects.githubusercontent.com/x', true], ['https://acct1.blob.core.windows.net/x', true],
    ['https://user:pw@objects.githubusercontent.com/x', false], ['https://objects.githubusercontent.com:8443/x', false],
    ['https://objects.githubusercontent.com.evil.example/x', false], ['https://evil.blob.core.windows.net.example/x', false]] as const)
    assert.equal(approvedStorage(new URL(url)), allowed, url);
  assert.ok(!existsSync(join(web.home, DOWNLOAD_DIR)), 'nothing is created for callers who never download');
  ok('file names stay plain and prefixed, and storage hosts match exactly');
} finally {
  for (const h of opened) h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

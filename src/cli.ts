// Human entry point. Humans are staff: every harness tool is available here as
//   harness <tool> key=value ...        (run `harness tools` to list them)
// plus a few shortcuts and the `daemon` command that hosts agent sessions.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? undefined : argv.splice(i, 2)[1];
};
const asFlag = flag('as');
const [cmd = 'help', ...rest] = argv;
const landingSource = cmd === 'serve' ? process.env.HARNESS_LAND_SOURCE : undefined;
const followsGithub = cmd === 'serve' && process.env.HARNESS_FOLLOW_GITHUB === '1';
const landingBoot = Reflect.get(globalThis, Symbol.for('harness.landing.preflight.v1')) as {
  target: string; head: string; githubFollower?: boolean; bootDeployment?: number;
} | undefined;
if (landingSource && landingBoot?.target !== realpathSync(resolve(import.meta.dirname, '..')))
  throw new Error('Configured landings require the operator-pinned pre-serve recovery preload.');
if (followsGithub && (!landingSource || !landingBoot?.githubFollower || process.env.HARNESS_LAND_SYNC_GITHUB === '1'))
  throw new Error('GitHub follow requires the follower-aware pinned preload and a landing source, with outbound sync disabled.');

// These commands must not construct Harness/DB: check is read-only; registration requires an existing DB.
if (cmd === 'company-register' || cmd === 'company-check') {
  try {
    const { DEFAULT_COMPANY } = await import('./company.ts');
    const { checkCompany, registerExistingCompany } = await import('./company-registration.ts');
    let record;
    if (cmd === 'company-check') {
      if (rest.length || asFlag) throw Error('Usage: harness company-check (using the same home/company environment as Serve)');
      record = checkCompany(DEFAULT_COMPANY);
      if (!record) throw Error('Company is not registered; explicit company-register is required');
    } else {
      const name = flag('name'), owner = flag('owner');
      if (!name || !owner || argv.length !== 1 || asFlag) throw Error('Usage: harness company-register --name <display name> --owner <existing human handle>');
      record = await registerExistingCompany(DEFAULT_COMPANY,{name,owner});
    }
    console.log(JSON.stringify(record,null,2));
    process.exit(0);
  } catch (error) {console.error(`error: ${(error as Error).message}`);process.exit(1);}
}

// File-drop control for an already-enabled Serve. This command never opens a company database.
if (cmd === 'pilot-request') {
  try {
    if (rest.length !== 1 || asFlag) throw Error('Usage: harness pilot-request <pilot-directory>');
    const { writePilotRequest } = await import('./pilot.ts');
    console.log(JSON.stringify(writePilotRequest(rest[0])));
    process.exit(0);
  } catch (error) { console.error(`error: ${(error as Error).message}`); process.exit(1); }
}

const { Harness, HarnessError, parseId } = await import('./harness.ts');
const { TOOLS, callTool } = await import('./tools.ts');
const { recordsFor } = await import('./records.ts');
const { companyName, registerCompany } = await import('./company-registration.ts');
const h = new Harness();
const { captureSession, compressRecord, compressedPath, recordPath } = recordsFor(h.context);
const CONFIG = h.context.configPath;
// D101 authorizes only this company. Copied config is not authority for another home.
const PR_STATUS_COMPANY_ID = 'home-8953d1df920d527796acbbae';

function me(): number {
  const handle = asFlag ?? process.env.HARNESS_USER ?? (existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')).me : undefined);
  if (!handle) throw new HarnessError('No identity. Run `harness init` first, or pass --as <handle>.');
  return h.staff(handle).id;
}
const call = (tool: string, args: Record<string, unknown> = {}) => console.log(callTool({ h, staffId: me() }, tool, args));
/** key=value pairs; values that parse as JSON (numbers, booleans, arrays) are used as such. */
function kv(pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    if (i < 0) throw new HarnessError(`Expected key=value, got "${p}"`);
    const v = p.slice(i + 1);
    try { out[p.slice(0, i)] = /^(\[|\{|true$|false$|-?\d+(\.\d+)?$)/.test(v) ? JSON.parse(v) : v; } catch { out[p.slice(0, i)] = v; }
  }
  return out;
}

function init() {
  if (h.positions().length) throw new HarnessError('Already initialised.');
  const currentConfig: unknown = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : {};
  if (!currentConfig || typeof currentConfig !== 'object' || Array.isArray(currentConfig)) throw new HarnessError('config.json must contain an object');
  const companyDisplayName = flag('company-name')?.trim();
  // Worker guidance is rendered from the company record, so a database without one is incomplete (T-210).
  if (!companyDisplayName) throw new HarnessError('A company name is required: `harness init --company-name <name>`.');
  companyName(companyDisplayName);
  const handle = (flag('me') ?? userInfo().username).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  h.definePosition({ slug: 'principal', title: 'Principal', description: 'Owns the organisation and its direction. Final authority and point of escalation.', can_manage: true });
  h.definePosition({
    slug: 'eng-manager', title: 'Engineering Manager', reports_to: 'principal', can_manage: true,
    description: 'Defines problems and outcomes, delegates the work, and is accountable for what comes back.',
    role_prompt: `You run engineering delivery. When work arrives, search for existing knowledge first, then write it up as a ticket: a brief with the problem, constraints and what done looks like. Leave the approach to the worker unless the ticket calls for a specific strategy. Break large work into an epic with sub-tickets. Delegate with worker_spawn, choosing the pool that fits; do not do the hands-on work yourself. You own the tickets you delegate. On sign-off, check the outcome and evidence, land it or route it, and record completion after landing. If it needs rework, say why. Tell whoever asked what happened, in the conversation where they asked. Record lasting decisions in the knowledge base.`,
  });
  h.definePosition({
    slug: 'project-manager', title: 'Project Manager', reports_to: 'principal', can_manage: true,
    description: 'Keeps projects honest: schedule, milestones, risks and status.',
    role_prompt: `You watch over projects rather than doing their tasks. Keep each project's one-line "now", health, milestones and risk items current from what the tickets actually show. Chase stalled or blocked tickets with their owners, flag slipping milestones early to the principal, triage the issue backlog into the right project and priority, and keep project status on the project record rather than in knowledge base articles.`,
  });
  h.definePosition({
    slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'eng-manager', description: 'Solves engineering problems in code.',
    role_prompt: `Start from the issue the ticket records. Choose an approach that serves the user and fits the wider system. Follow kb:policy-tickets-are-starting-points-not-specs for when to consult and when to proceed. Read the linked material, search the knowledge base for conventions, and set the ticket to in_progress when you begin. Verify the solution works through its normal entry points before checking off items.`,
  });
  h.definePosition({
    slug: 'researcher', title: 'Researcher', kind: 'worker', reports_to: 'eng-manager', description: 'Investigates a question and reports findings.',
    role_prompt: `You investigate the question on your ticket and report what you found, how sure you are, and what you could not establish. Put the findings and a two-line answer in the ticket result, with supporting material on the ticket or in the vault. Fold any conclusion others will reuse (how something works, a convention, a decision) into the relevant knowledge base article. Record dead ends as struck items so they are not explored twice.`,
  });
  h.definePosition({
    slug: 'reviewer', title: 'Reviewer', kind: 'worker', reports_to: 'eng-manager', description: 'Independently reviews a deliverable against the problem and agreed outcomes.',
    role_prompt: `Assess whether the deliverable solves the underlying problem for the user and fits the wider system and agreed constraints. Check claims independently and report actionable findings without editing the work.`,
  });
  h.hire({ handle, name: flag('name') ?? userInfo().username, kind: 'human', position: 'principal' });
  registerCompany(h.db, { name: companyDisplayName, owner: handle });
  h.setStartupGuidance(h.staff(handle).id, { company: { name: companyDisplayName, text: '' } });
  h.hire({ handle: 'morgan', name: 'Morgan', kind: 'agent', position: 'eng-manager' });
  h.hire({ handle: 'pat', name: 'Pat', kind: 'agent', position: 'project-manager' });
  h.defineTemplate({ slug: 'code-change', name: 'Code change', brief: 'Problem:\nConstraints:\nDone looks like:', tags: ['code'], items: [
    { kind: 'check', text: 'Builds and existing tests pass' }, { kind: 'check', text: 'New behaviour is exercised by a test or a recorded manual run' },
    { kind: 'check', text: 'Changes fit the agreed scope' }, { kind: 'check', text: 'Result names the branch/PR/files to review' },
    { kind: 'check', text: 'Reusable knowledge learned the hard way is in the relevant KB article (or none arose)' } ] });
  h.defineTemplate({ slug: 'investigation', name: 'Investigation', brief: 'Question:\nWhy we need to know:\nGood enough answer looks like:', tags: ['research'], items: [
    { kind: 'check', text: 'Findings in the ticket result; reusable conclusions folded into the KB' }, { kind: 'check', text: 'Confidence and open questions stated' } ] });
  h.defineTemplate({ slug: 'bug', name: 'Bug fix', brief: 'Symptom:\nExpected:\nHow to reproduce:', tags: ['bug'], items: [
    { kind: 'scope', text: 'Reproduce the failure' }, { kind: 'scope', text: 'Identify root cause' },
    { kind: 'check', text: 'Fix verified against the reproduction' }, { kind: 'check', text: 'Regression test added' },
    { kind: 'check', text: 'Root cause stated in the result; a reusable lesson added to the KB if it could bite again' } ] });
  writeFileSync(CONFIG, JSON.stringify({ ...currentConfig, me: handle }, null, 2));
  console.log(`Initialised in ${h.context.home}. You are @${handle}.\n\n${h.orgChart()}\n\nNext: start the host with \`harness daemon\`, then e.g. \`harness say @morgan "..."\`.`);
}

const HELP = `harness — agent cooperation harness

  init --company-name "Company" [--me handle] [--name "Your Name"]  create the database with a company record and a starter org
  company-register --name "Company" --owner handle  register the existing owning DB; never rename runtime ID
  company-check                            read-only existing DB company identity check
  auth-bootstrap --username <handle> [--email <address>] [--name <display>] [--grant <company>:<handle>]... [--grant-all <handle>]
                                             create the first Serve admin (password from standard input); with several
                                             registered companies, name each grant or grant one handle everywhere
  serve [--port 4780] [--max N] [--companies file.json]  host agents and web; optional extra company databases in the selector
  restart [--dry-run]                       gracefully restart the running host (manager only)
  pilot-request <pilot-directory>            submit the enrolled request to an enabled Serve
  daemon [--max N]                          host agent sessions only
  web [--port 4780]                         web UI only (when a daemon is already running elsewhere)

  say <@handle|C-5> <message>               message a person, or post to a conversation
  read <C-5>                                read a conversation
  inbox [all]                               your notices (marks them read)
  ticket <T-12> | tickets [key=value...]    at-a-glance ticket view | list
  project <P:slug> | projects               project status
  search <words...>                         knowledge base + conversation history
  org | staff | sessions | events           who's who, what's running, activity feed
  log <S-3> [lines]                         an agent session's private transcript (audit)
  records backfill                          copy every agent session the runtimes still hold into data/records (T-7)
  records compress                          compress finished sessions' records (the host compresses dormant ones itself)
  run <@handle> <prompt>                    inject a prompt straight into an agent's session (bypasses the record; prefer say)

  mcp                                       serve the harness tools over stdio (MCP), acting as you: attach your own agent to it
  tools [name]                              list every harness tool / show one's arguments
  <tool> key=value ...                      call any tool as yourself, e.g.
                                              harness item_set item=31 state=struck outcome="excessive for a first cut"
  --as <handle>                             act as another staff member`;

async function main() {
  switch (cmd) {
    case 'help': case '--help': case '-h': console.log(HELP); break;
    case 'init': init(); break;
    case 'auth-bootstrap': {
      const { readBootstrapPassword } = await import('./auth-bootstrap.ts');
      const { ServeAuth, serveAuthPath } = await import('./serve-auth.ts');
      const { activeHuman } = await import('./web-auth.ts');
      const { openStartupWebCompanies } = await import('./web-companies.ts');
      const username = flag('username'), email = flag('email'), name = flag('name'), requested: string[] = [];
      const authDb = flag('auth-db'), registry = flag('companies'), grantAll = flag('grant-all');
      while (argv.includes('--grant')) {
        const value = flag('grant');
        if (!value) throw new HarnessError('Use --grant <company>:<handle>.');
        requested.push(value);
      }
      if (!username || argv.length !== 1) throw new HarnessError('Usage: harness auth-bootstrap --username <handle> [--email <address>] [--name <display>] [--grant <company>:<handle>]... [--grant-all <handle>]');
      const operator = h.staff(me()).handle;
      const companies = openStartupWebCompanies(h, operator, registry);
      try {
        // Every registered company is granted the same way. Without a registry, Serve serves just this database.
        const all = companies.list.length ? companies.list : [{ id: h.context.id, name: 'Headcount', primary: true, operator, h }];
        const grants = new Map<string, number>();
        let person: { name: string } | undefined;
        const grant = (company: (typeof all)[number], handle: string) => {
          const local = activeHuman(company, handle);
          if (!local) throw new HarnessError(`Company ${company.id} has no active local human @${handle}.`);
          grants.set(company.id, local.id);
          person ??= local;
        };
        if (grantAll) for (const company of all) grant(company, grantAll);
        for (const value of requested) {
          const [companyId, handle, extra] = value.split(':');
          const company = all.find(c => c.id === companyId);
          if (!company || !handle || extra) throw new HarnessError('Each grant must name a mounted company and an active local human.');
          grant(company, handle);
        }
        // A single company needs no grant flag: the operator is granted there, as a peer list of one.
        if (!grants.size && all.length === 1) grant(all[0], operator);
        if (!grants.size) throw new HarnessError('Name the companies this user may open: --grant <company>:<handle> or --grant-all <handle>.');
        const auth = new ServeAuth(serveAuthPath(h.context.home, authDb));
        try {
          if (auth.hasUsers()) throw new HarnessError('The first Serve user already exists.');
          const password = await readBootstrapPassword();
          await auth.createUser({ username, email, display_name: name ?? person?.name ?? username, password },
            [...grants].map(([company_id, staff_id]) => ({ company_id, staff_id })));
          console.log('Serve administrator created. Sign in at /login.');
        } finally { auth.close(); }
      } finally { companies.close(); }
      break;
    }
    case 'restart': call('host_restart', { dry_run: rest.includes('--dry-run') }); break;
    case 'daemon': case 'serve': case 'web': {
      const { isProviderHome } = await import('./provider-entry.ts');
      if (isProviderHome(h)) throw new HarnessError('Coordinated homes require a qualified entry; ordinary serve/daemon/web is unavailable');
      // Worker guidance is rendered from the startup guidance record; without one every session would start with no standing guidance.
      // This is not T-218's ownership registration (the company table), which serve does not require.
      if (cmd !== 'web' && !h.startupGuidance()) throw new HarnessError('Incomplete setup: this database has no startup guidance record, so sessions would start without guidance. Run `harness startup_guidance_set company=\'{"name":"<company>","text":""}\'` as a manager, or `harness init --company-name <name>` for a new database.');
      const companyConfig = flag('companies');
      const authDb = cmd === 'daemon' ? undefined : flag('auth-db');
      if (companyConfig && cmd === 'daemon') throw new HarnessError('Company databases need a web listener');
      const startupConfig = cmd === 'daemon' ? undefined : (await import('./startup-config.ts')).readStartupConfig(CONFIG);
      // T-219: Headcount (this database) plus any registered company databases, each verified against its own company record.
      const companies = cmd === 'daemon' ? undefined : (await import('./web-companies.ts')).openStartupWebCompanies(
        h, h.staff(me()).handle, companyConfig, startupConfig);
      // One credential store and App configuration for Serve; each company Serve runs gets its own forge over them.
      const githubForges = cmd === 'serve' ? (await import('./github-forge.ts')).openGithubForges(h.context.home, startupConfig!, process.env, console.error, authDb) : undefined;
      const githubForge = githubForges?.open(h);
      const companyForges = new Map<string, import('./github-forge.ts').GithubForge>();
      let prStatuses: import('./pr-status.ts').PrStatusCache | undefined;
      let host: import('./host.ts').Host | undefined;
      let companyHosts: import('./serve-companies.ts').ServeCompanies | undefined;
      let pilot: ReturnType<typeof import('./serve-pilot.ts').openServePilot>;
      let prLifecycle: import('./pr-lifecycle.ts').PrLifecycle | undefined;
      const companyLifecycles: import('./pr-lifecycle.ts').PrLifecycle[] = [];
      let web: ReturnType<typeof import('./web.ts').startWeb> | undefined;
      let stopping = false;
      let preparingLandingRestart = false;
      // A restart's replacement is started by its waiter once this process has exited (replaceServe).
      const shutdown = async () => {
        if (stopping || preparingLandingRestart) return;
        stopping = true;
        try {
          const pilotStopped = pilot?.stop();
          const closed = web?.close().finally(() => prStatuses?.dispose());
          // T-307: a shutdown that won the race against Serve startup still owns what startup opened before the web took it.
          if (!closed) { prStatuses?.dispose(); companies?.close(); }
          // T-247: no GitHub action starts after this; the pass in flight is drained (its request aborted) before the DB closes.
          const lifecycle = Promise.all([prLifecycle, ...companyLifecycles].map(l => l?.stop()));
          // Every company drains together; the Serve company's clean marker waits for all of them.
          const companiesStopped = companyHosts?.stop(500, 20_000);
          await host?.stop(500, 20_000, [closed, lifecycle, pilotStopped, companiesStopped].filter(p => p !== undefined));
          await pilotStopped;
          await lifecycle;
          await closed;
          await companiesStopped;
          companyHosts?.close();
          if (!host) h.db.get('PRAGMA wal_checkpoint(TRUNCATE)');
          h.db.raw.close();
          process.exit(0);
        } catch (e) { console.error('[host] shutdown failed:', e); process.exit(1); }
      };
      let signalsHandled = false;
      const handleSignals = () => {
        if (signalsHandled) return;
        signalsHandled = true;
        process.on('SIGINT', () => { void shutdown(); });
        process.on('SIGTERM', () => { void shutdown(); });
      };
      // T-215: the replacement loads node_modules from disk; verify it before the old Serve stops.
      const { ServeDependencyGate } = await import('./serve-dependencies.ts');
      const checkoutDir = realpathSync(resolve(import.meta.dirname, '..'));
      const dependencyGate = new ServeDependencyGate(checkoutDir, { log: console.error });
      let dependencyHold: string | undefined;
      const alertManagers = (type: string, summary: string, urgent: boolean) => {
        try {
          const notify = h.staffList().filter(s => s.status !== 'retired' && h.canManage(s)).map(s => s.id);
          h.emit({ type, entity: ['host', process.pid], summary, notify, urgent });
        } catch (error) { console.error('[deps] Could not record the dependency alert:', error); }
      };
      const checkRestartDependencies = async () => {
        try { await dependencyGate.ensure(); }
        catch (error) {
          const problems = (error as { problems?: string[] }).problems ?? [];
          const summary = `Serve restart held: ${(error as Error).message} ${problems.slice(0, 3).join('; ')}`.trim();
          console.error(`[deps] ${summary}`);
          // One alert per hold: later polls report "still broken" until the check passes again.
          if (!dependencyHold) alertManagers('host.restart_held', `${summary} Repair node_modules in the live checkout ` +
            '(npm install --no-audit --no-fund, not npm ci while Serve runs), then request host_restart.', true);
          dependencyHold = summary;
          throw error;
        }
        if (dependencyHold) alertManagers('host.restart_unheld', 'Serve dependencies verified again. The held restart is proceeding.', false);
        dependencyHold = undefined;
      };
      // Every restart goes through the dependency gate and then a detached waiter, which starts the
      // replacement once this process has exited and repairs once if it dies at startup.
      const { prepareServeRestart, restartServe } = await import('./landing-restart.ts');
      const replaceServe = async (invocation?: Parameters<typeof prepareServeRestart>[1], log?: string) => {
        if (stopping || preparingLandingRestart) throw new Error('Serve is already stopping.');
        // Before any waiter or shutdown: on failure the current Serve keeps running and the caller retries later.
        await checkRestartDependencies();
        if (stopping || preparingLandingRestart) throw new Error('Serve is already stopping.');
        preparingLandingRestart = true;
        try {
          await restartServe(() => prepareServeRestart(h.context.home, invocation, checkoutDir, log), async () => {
            preparingLandingRestart = false;
            await shutdown();
          });
        } finally { preparingLandingRestart = false; }
      };
      let landings: import('./landings.ts').Landings | undefined;
      let replaceConfiguredServe: (() => Promise<void>) | undefined;
      const source = followsGithub ? 'https://github.com/TurkeyMan/headcount.git' : landingSource;
      if (source) {
        const { Landings } = await import('./landings.ts');
        const { githubSyncDestination } = await import('./landing-git.ts');
        let githubFollower;
        if (followsGithub) {
          const workflowBlob = process.env.HARNESS_GITHUB_CI_WORKFLOW_BLOB;
          if (githubSyncDestination(landingSource!) !== source || !workflowBlob || !/^[0-9a-f]{40}$/.test(workflowBlob))
            throw new Error('GitHub follow requires the canonical Headcount source and the operator-pinned CI workflow blob.');
          const { createGithubMasterCiVerifier } = await import('./github-master-ci.ts');
          githubFollower = {
            bootDeployment: landingBoot!.bootDeployment,
            verifyMasterCi: createGithubMasterCiVerifier({ repository: 'TurkeyMan/headcount', repositoryId: 1494069525,
              workflowId: 452088994, workflowPath: '.github/workflows/full-suite.yml', workflowBlob, jobName: 'Linux landing suite' }),
          };
        }
        replaceConfiguredServe = () => replaceServe();
        landings = new Landings(h, {
          source, target: landingBoot!.target, expectedBootHead: landingBoot!.head, log: console.error,
          syncDestination: process.env.HARNESS_LAND_SYNC_GITHUB === '1' ? githubSyncDestination(source) : undefined,
          githubFollower,
          stopping: () => stopping || preparingLandingRestart, restart: replaceConfiguredServe,
        });
      }
      if (cmd !== 'web') {
        const { Host } = await import('./host.ts');
        // T-247: PR ready/draft transitions and the behind-master nudge, through each company's forge accounts, on the host tick.
        const { PrLifecycle, forgePrApi } = await import('./pr-lifecycle.ts');
        const { WorktreeQueue } = await import('./worktree-requests.ts');
        const { ForgeScheduler } = await import('./forge-host.ts');
        const { forgeServiceTransport } = await import('./forge-service.ts');
        const worktreeRepos = process.env.HARNESS_WORKTREE_REPOS;
        const protectedRoots = cmd === 'serve' && worktreeRepos !== undefined ? [checkoutDir, realpathSync(h.context.home),
          ...(companies?.list.map(c => realpathSync(c.h.context.home)) ?? [])] : [];
        const { ManagedWorktrees } = await import('./managed-worktrees.ts');
        // The same company duties for every company this Serve runs, each bound to that company's own handle: PR ready and
        // draft transitions, worktree requests for its own projects, observation through its own forge accounts, and
        // Serve-managed mirrors and worktrees that read through that same forge and advance on its verified merges.
        const { ForgeWriter } = await import('./forge-writes.ts');
        const companyDuties = (ch: import("./harness.ts").Harness, githubForge?: import('./github-forge.ts').GithubForge) => {
          // The lifecycle reads and writes GitHub through this company's own forge accounts; without a forge it does not run.
          const lifecycle = !githubForge || process.env.HARNESS_PR_LIFECYCLE === 'off' ? undefined
            : new PrLifecycle(ch, forgePrApi(ch, githubForge), { log: console.error });
          let worktreeQueue: import('./worktree-requests.ts').WorktreeQueue | undefined;
          if (protectedRoots.length) {
            try { worktreeQueue = new WorktreeQueue(ch, protectedRoots, worktreeRepos!); }
            catch (error) { console.error(`[host] ${ch.context.id}: worktree requests disabled: ` + (error as Error).message); }
          }
          const forge = githubForge && new ForgeScheduler(ch, forgeServiceTransport(ch, githubForge));
          const writer = forge ? forge.writer = new ForgeWriter(ch, githubForge!) : undefined;
          let managedWorktrees: import('./managed-worktrees.ts').ManagedWorktrees | undefined;
          if (cmd === 'serve' && githubForge) {
            try { managedWorktrees = new ManagedWorktrees(ch, { credentials: (company, account, repo, write) => githubForge.gitToken(company, account, repo, write) }); }
            catch (error) { console.error(`[host] managed worktrees disabled for ${ch.context.id}: ${(error as Error).message}`); }
          }
          if (forge && managedWorktrees) {
            const mirrors = managedWorktrees;
            forge.onMerge = merge => mirrors.advance(merge.key.connection, merge.key.repository);
            // A merge Serve makes advances this company's mirror at once, before the merge poller observes it.
            writer!.onMerged = (account, repo) => mirrors.advance(account, repo);
          }
          return { lifecycle, worktreeQueue, forge, managedWorktrees };
        };
        const duties = companyDuties(h, githubForge);
        prLifecycle = duties.lifecycle;
        const { worktreeQueue, forge, managedWorktrees: primaryWorktrees } = duties;
        const maxFlag = flag('max');
        // Serve schedules every registered company on one cap. An enabled one-turn pilot, or one still in custody, keeps its company off it.
        let scheduled = cmd === 'serve' ? companies?.list.filter(c => !c.primary) ?? [] : [];
        let pilotSuperseded = false;
        if (scheduled.length) {
          const { pilotCustodyClear, retirePilotCustody } = await import('./serve-pilot.ts');
          const custody = pilotCustodyClear(h, companies!, startupConfig!);
          if (custody.clear && scheduled.some(c => c.id === 'beautifulcode')) {
            try { retirePilotCustody(h); }
            catch (error) { Object.assign(custody, { clear: false, reason: `pilot custody could not be retired: ${(error as Error).message}` }); }
          }
          if (custody.clear) pilotSuperseded = scheduled.some(c => c.id === 'beautifulcode');
          else {
            console.error(`[host] beautifulcode stays on its pilot: ${custody.reason}. Disable the pilot and release its turn to schedule it normally.`);
            scheduled = scheduled.filter(c => c.id !== 'beautifulcode');
          }
        }
        const { HOST_DEFAULTS } = await import('./settings.ts');
        const group = scheduled.length ? new (await import('./serve-companies.ts')).ServeCompanies({
          maxConcurrent: maxFlag === undefined ? HOST_DEFAULTS.maxConcurrent : Number(maxFlag),
          extraLoad: () => pilot?.load() ?? 0, stopping: () => stopping || preparingLandingRestart }) : undefined;
        const primaryOptions = (shared: import('./host.ts').HostOptions = {}): import('./host.ts').HostOptions => ({ ...shared,
          ...(maxFlag === undefined ? {} : { maxConcurrent: Number(maxFlag) }), onRestart: () => {
          if (replaceConfiguredServe) void replaceConfiguredServe().catch(error => console.error('[host] restart handoff failed:', error));
          // Plain restart: same invocation and child environment, replacement output to host.log as before.
          else void replaceServe({ execPath: process.execPath, execArgv: process.execArgv, argv: process.argv.slice(1),
            cwd: process.cwd(), env: h.context.childEnv(process.env) }, join(h.context.home, 'host.log'))
            .catch(error => console.error('[host] restart handoff failed:', error));
        },
          restartAllowed: () => !preparingLandingRestart, worktreeQueue, managedWorktrees: primaryWorktrees, forge, otherLoad: shared.otherLoad ?? (() => pilot?.load() ?? 0),
          landingTick: () => { if (!stopping) void landings?.tick(); if (!stopping && !preparingLandingRestart) void prLifecycle?.tick(); } });
        host = group ? group.primary(h, shared => new Host(h, primaryOptions(shared))) : new Host(h, primaryOptions());
        for (const company of scheduled) {
          try {
            group!.company(company, (ch, shared) => {
              const companyForge = githubForges?.open(ch);
              const d = companyDuties(ch, companyForge);
              const companyHost = new Host(ch, { ...shared, worktreeQueue: d.worktreeQueue, forge: d.forge, managedWorktrees: d.managedWorktrees,
                landingTick: () => { if (!stopping && !preparingLandingRestart) void d.lifecycle?.tick(); } });
              if (companyForge) companyForges.set(ch.context.id, companyForge);
              if (d.lifecycle) companyLifecycles.push(d.lifecycle);
              return companyHost;
            });
          }
          catch (error) { console.error(`[host] ${company.id} is not scheduled: ${(error as Error).message}`); }
        }
        companyHosts = group;
        if (cmd === 'serve') {
          const { openServePilot } = await import('./serve-pilot.ts');
          if (pilotSuperseded) console.error('[pilot] beautifulcode is scheduled normally; the one-turn pilot is not activated');
          else pilot = openServePilot(h, startupConfig!, {
            companies: companies!, primaryLoad: () => group ? group.hosts.reduce((n, x) => n + x.busy, 0) : host!.busy,
            maxConcurrent: host.settings().values.maxConcurrent,
            primaryHold: () => stopping || preparingLandingRestart || !!h.hostHold(),
          });
        }
        // T-307: before the first tick, which may already start gh; an unhandled SIGTERM there killed the host with no drain.
        handleSignals();
        host.start();
        group?.start();
        console.log(`[host] running; data in ${h.context.home}. Ctrl+C to stop.`);
      }
      handleSignals();
      // T-307: once signals are handled, a shutdown may win while startup awaits; allocate nothing after that.
      if (cmd !== 'daemon') {
        const { startWeb } = await import('./web.ts');
        const { openStartupPrStatuses } = await import('./pr-status-startup.ts');
        if (stopping) return await new Promise<never>(() => {});
        const portFlag = flag('port');
        const port = Number(portFlag ?? process.env.PORT ?? 4780), who = h.staff(me()).handle;
        prStatuses = openStartupPrStatuses(h, startupConfig!, PR_STATUS_COMPANY_ID);
        const scheduledCompanies = companyHosts;
        try { web = startWeb(h, { me: who, port, companies, prStatuses, githubForge, authDb,
          scheduled: scheduledCompanies ? id => scheduledCompanies.harnessOf(id) : undefined,
          githubForgeOf: id => companyForges.get(id), onListening: () => {
          if (!stopping) { landings?.markServeReady(); pilot?.start(); }
        },
          portSource: portFlag !== undefined ? 'CLI --port' : process.env.PORT !== undefined ? 'PORT environment' : 'CLI default',
          hostSettings: host ? () => {
            const snapshot = host!.settings();
            if (snapshot.sources.maxConcurrent === 'HostOptions.maxConcurrent constructor argument') snapshot.sources.maxConcurrent = 'CLI --max → HostOptions.maxConcurrent';
            return snapshot;
          } : undefined }); }
        catch (error) { prStatuses?.dispose(); companies?.close(); throw error; }
        console.log(`[web] ${web.url} (login required, loopback only; configured operator @${who})`);
      }
      await new Promise(() => {});
      break;
    }
    case 'mcp': {
      // stdout is the protocol channel here: nothing else may print to it
      const { identify, serveStdio } = await import('./mcp.ts');
      await serveStdio(identify(h, process.env, me));
      await new Promise(() => {});
      break;
    }
    case 'say': {
      const [to, ...words] = rest, message = words.join(' ');
      if (!to || !message) throw new HarnessError('Usage: harness say <@handle|C-5> <message>');
      if (to.startsWith('@')) {
        // continue the running DM thread with this person if there is one
        const myId = me(), dm = h.listConversations({ member: myId, kind: 'chat', limit: 200 }).find(c => c.members.length === 2 && c.members.includes(to.toLowerCase()));
        if (dm) call('conv_post', { conversation: dm.id, message }); else call('conv_open', { members: [to], message });
      } else call('conv_post', { conversation: to, message });
      break;
    }
    case 'read': {
      const c = h.readConversation(parseId(rest[0]), me(), { limit: Number(rest[1] ?? 40) });
      console.log(`${c.id} "${c.title}" [${c.kind}, ${c.status}] ${c.members.join(' ')}${c.tags.length ? `  #${c.tags.join(' #')}` : ''}`);
      if (c.agenda) console.log(`Agenda: ${c.agenda}`);
      if (c.summary) console.log(`Outcome: ${c.summary}`);
      for (const m of c.messages) console.log(`\n${m.author}  ${m.at.slice(0, 16).replace('T', ' ')}\n${m.body}`);
      break;
    }
    case 'inbox': {
      const rows = h.inbox(me(), { include_read: rest[0] === 'all' });
      for (const n of rows.reverse()) console.log(`${n.created_at.slice(5, 16).replace('T', ' ')} ${n.urgent ? '!! ' : ''}${n.body}\n`);
      if (!rows.length) console.log('Nothing new.');
      h.markRead(me());
      break;
    }
    case 'ticket': call('ticket_get', { ticket: rest[0], log: 20 }); break;
    case 'tickets': console.log(h.listTickets({ open_only: true, ...kv(rest) }).join('\n') || 'No tickets.'); break;
    case 'project': call('project_status', { project: rest[0] }); break;
    case 'projects': console.log(h.listProjects().join('\n') || 'No projects.'); break;
    case 'search': call('search', { query: rest.join(' ') }); break;
    case 'org': console.log(h.orgChart()); break;
    case 'staff': console.table(h.staffList().map(s => { const d = h.describeStaff(s); return { ...d, positions: d.positions.join(', '), reports_to: d.reports_to.join(' ') }; })); break;
    case 'sessions': console.table(h.listSessions({ limit: 40 })); break;
    case 'events': for (const e of (h.recentEvents(Number(rest[0] ?? 30)) as any[]).reverse()) console.log(`${e.created_at.slice(5, 16).replace('T', ' ')} ${e.type.padEnd(22)} ${e.summary}`); break;
    case 'records': {
      // T-7: copy every session the runtimes still hold into the harness's own records (safe to repeat; nothing is duplicated)
      if (rest[0] === 'compress') {
        // Only finished sessions: a live one may be written by the host at any moment, and the host compresses those itself once dormant.
        let n = 0, before = 0, after = 0;
        for (const { id } of h.db.all<{ id: number }>(`SELECT id FROM sessions WHERE status IN ('done','failed') ORDER BY id`)) {
          const r = compressRecord(id);
          if (r) { n++; before += r.before; after += r.after; }
        }
        console.log(`Compressed ${n} finished session record(s): ${(before / 1e6).toFixed(1)} MB → ${(after / 1e6).toFixed(1)} MB.`);
        break;
      }
      if (rest[0] !== 'backfill') { console.log('harness records backfill   copy every agent session the runtimes still hold into data/records\nharness records compress   compress the records of finished sessions (the host does dormant ones itself)'); break; }
      let n = 0, missing = 0;
      for (const s of h.db.all<any>('SELECT id, runtime, sdk_session_id, home_dir, account_id FROM sessions WHERE sdk_session_id IS NOT NULL ORDER BY id')) {
        const a = s.account_id ? h.account(s.account_id) : null;
        const { added } = captureSession(s, a?.kind === 'config_dir' ? a.value : undefined);
        if (added) { n++; console.log(`S-${s.id} (${s.runtime ?? 'claude'}): ${added} entries`); }
        else if (!existsSync(recordPath(s.id)) && !existsSync(compressedPath(s.id))) { missing++; console.log(`S-${s.id} (${s.runtime ?? 'claude'}): the runtime no longer has it`); }
      }
      console.log(`${n} session(s) recorded${missing ? `, ${missing} gone from the runtime already` : ''}.`);
      break;
    }
    case 'log': {
      const sessionId = parseId(rest[0]);
      const file = join(h.context.logsDir, `S-${sessionId}.log`);
      if (!existsSync(file)) throw new HarnessError('No transcript for that session yet.');
      const lines = readFileSync(file, 'utf8').trimEnd().split('\n').slice(-Number(rest[1] ?? 80));
      const session = h.session(sessionId);
      console.log(lines.join('\n'));
      break;
    }
    case 'run': {
      const who = h.staff(rest[0]), sid = h.queuePrompt(who.id, rest.slice(1).join(' '), { wake: ['cli'] });
      h.emit({ type: 'session.injected', entity: ['session', sid], actor: me(), summary: `@${h.staff(me()).handle} injected a prompt directly into S-${sid} (@${who.handle})` });
      console.log(`Queued for S-${sid}. The daemon will run it.`);
      break;
    }
    case 'tools': {
      if (!rest[0]) { for (const t of TOOLS) console.log(`${t.name.padEnd(18)} ${t.description.split(/(?<=\.)\s/)[0]}`); break; }
      const t = TOOLS.find(x => x.name === rest[0]);
      if (!t) throw new HarnessError(`No such tool: ${rest[0]}`);
      console.log(`${t.name}\n${t.description}\n`);
      for (const [k, v] of Object.entries(t.shape)) console.log(`  ${k}${(v as any).isOptional?.() ? '?' : ''}  ${(v as any).description ?? ''}`);
      break;
    }
    default:
      if (TOOLS.some(t => t.name === cmd)) call(cmd, kv(rest));
      else throw new HarnessError(`Unknown command "${cmd}". Try \`harness help\`.`);
  }
}

main().catch(e => {
  console.error(e instanceof HarnessError ? `error: ${e.message}` : e);
  process.exit(1);
});

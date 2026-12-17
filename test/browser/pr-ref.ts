// Pull request shorthand in Chromium over the real index and server: worker chooser, ticket view and chat text.
// Disposable home only: no Host, provider or live GitHub.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';

for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const h = new Harness(new DB(new CompanyContext(mkdtempSync(join(tmpdir(), 'pr-ref-')), 'pr-ref')));
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'human', kind: 'human', position: 'principal' });
const by = h.staff('human').id;

const at = new Date().toISOString();
h.db.run(`INSERT INTO forge_accounts (id,provider,authority,installation_id,generation,state,updated_at) VALUES (1,'github','github.com','1',1,'ok',?),(2,'github','github.com','2',1,'ok',?)`, at, at);
const repos: [number, string, string][] = [[1, '1', 'acme/alpha'], [1, '2', 'acme/beta'], [1, '3', 'acme/widgets'], [2, '4', 'other/widgets']];
for (const [account, id, name] of repos) h.db.run('INSERT INTO forge_account_repositories (account_id,repo_id,name,base) VALUES (?,?,?,?)', account, id, name, 'main');
const projects: Record<string, string[]> = { solo: ['1'], multi: ['1', '2'], clash: ['3'], both: ['3', '4'] };
for (const [slug, ids] of Object.entries(projects)) {
  const project = h.defineProject({ by, slug, name: slug }).id;
  for (const id of ids) h.db.run('INSERT INTO forge_project_repositories (project_id,account_id,repo_id,base) VALUES (?,?,?,?)', project, repos.find(r => r[1] === id)![0], id, 'main');
}
h.defineProject({ by, slug: "bare", name: "bare" });

const pr = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
const tickets: Record<string, number> = {};
function worker(handle: string, project: string | null, links: [string, number][]) {
  h.hire({ handle, kind: 'agent' });
  const ticket = h.createTicket({ by, owner: 'human', assignee: handle, title: 'Fixture ' + handle, ...(project ? { project } : {}) });
  tickets[handle] = ticket;
  h.db.insert('INSERT INTO sessions(staff_id,status,ticket_id,runtime,model,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', h.staff(handle).id, 'idle', ticket, 'codex', 'fixture-model', at, at);
  for (const [repo, n] of links) h.saveCodeRef(ticket, by, { repo_url: `https://github.com/${repo}`, pr_url: pr(repo, n) });
}
worker('solo', 'solo', [['acme/alpha', 11], ['acme/beta', 12]]);
worker('multi', 'multi', [['acme/alpha', 21], ['acme/beta', 22]]);
worker('clash', 'clash', [['acme/widgets', 31], ['other/widgets', 32]]);
worker('both', 'both', [['acme/widgets', 41], ['other/widgets', 42]]);
worker('bare', 'bare', [['acme/alpha', 51], ['acme/widgets', 52]]);
worker('nobody', null, [['acme/alpha', 61], ['acme/beta', 62]]);
// Neither repository is linked to any project, and both are named widgets.
worker('loose', null, [['free/widgets', 7], ['zed/widgets', 7]]);
const item: Record<string, number> = {};
for (const handle of ['solo', 'multi', 'nobody']) {
  item[handle] = h.addItem({ on: 'T-' + tickets[handle], by, kind: 'check', text: 'Checklist entry', reason: 'fixture' });
  h.updateTicket(tickets[handle], by, { brief: `Fixes #11 and covers item #${item[handle]}; see T-2 item #456 and check #457.` });
}

const conv = h.openConversation({ by, members: ['solo'], title: 'Shorthand' });
h.post(conv, by, 'see beta#5, acme/widgets#7, other/widgets#8, widgets#9, nope#2, #3, item #4 and T-1 plus alpha#6.');

let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'human', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const issues: string[] = [];
  page.on('pageerror', error => issues.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
  await page.goto(web.url);
  await page.locator('.person[data-handle="solo"] .row-pr').waitFor();

  // Worker rows: the chooser labels each pull request by the worker's project.
  const chooserLabels = async (handle: string) => {
    await page.locator(`.person[data-handle="${handle}"] .row-pr`).click();
    await page.locator('.pr-chooser').waitFor({ state: 'visible' });
    const labels = (await page.locator('.pr-chooser a').allInnerTexts()).map(text => text.split(' · ')[0].trim());
    await page.keyboard.press('Escape');
    await page.locator('.pr-chooser').waitFor({ state: 'detached' });
    return labels;
  };
  assert.deepEqual(await chooserLabels('solo'), ['#11', 'beta#12'], 'single-repo project: naked for its own repository, qualified otherwise');
  assert.deepEqual(await chooserLabels('multi'), ['alpha#21', 'beta#22'], 'multi-repo project qualifies with the repository name');
  assert.deepEqual(await chooserLabels('clash'), ['#31', 'other/widgets#32'], 'same name across owners takes the owner');
  assert.deepEqual(await chooserLabels('both'), ['acme/widgets#41', 'other/widgets#42']);
  assert.deepEqual(await chooserLabels('bare'), ['alpha#51', 'acme/widgets#52'], 'a project with no linked repository is unaffiliated');
  assert.deepEqual(await chooserLabels('nobody'), ['alpha#61', 'beta#62'], 'a ticket with no project is unaffiliated');
  assert.deepEqual(await chooserLabels('loose'), ['free/widgets#7', 'zed/widgets#7'], 'unlinked repositories sharing a name are told apart by owner');
  pass('worker rows disambiguate by project repositories');

  // Ticket view: the declared pull request labels follow the same rule.
  const ticketLabels = async (handle: string) => {
    await page.goto(`${web.url}/#/tickets/T-${tickets[handle]}`);
    await page.getByText('Fixture ' + handle, { exact: true }).first().waitFor();
    await page.locator('.code-refs a[href*="/pull/"]').first().waitFor();
    return page.locator('.code-refs a[href*="/pull/"]').allInnerTexts();
  };
  assert.deepEqual(await ticketLabels('solo'), ['#11', 'beta#12']);
  assert.deepEqual(await ticketLabels('both'), ['acme/widgets#41', 'other/widgets#42']);
  assert.deepEqual(await ticketLabels('nobody'), ['alpha#61', 'beta#62']);
  assert.deepEqual(await ticketLabels('loose'), ['free/widgets#7', 'zed/widgets#7'], 'unlinked repositories sharing a name are told apart by owner');
  pass('ticket view disambiguates by project repositories');

  // Naked #N in a ticket resolves against the project's single repository, but never an item number or without one.
  const briefLinks = async (handle: string) => {
    await page.goto(`${web.url}/#/tickets/T-${tickets[handle]}`);
    await page.getByText('Fixture ' + handle, { exact: true }).first().waitFor();
    await page.getByText('Checklist entry').first().waitFor();
    return page.locator('.brief, .ticket-brief').locator('a[href*="/pull/"]').evaluateAll(as => as.map(a => [a.textContent, (a as HTMLAnchorElement).href]));
  };
  assert.deepEqual(await briefLinks('solo'), [['#11', pr('acme/alpha', 11)]], 'single-repo project links the PR and leaves the item number alone');
  assert.deepEqual(await briefLinks('multi'), [], 'several repositories: naked numbers stay text');
  assert.deepEqual(await briefLinks('nobody'), [], 'unaffiliated: naked numbers stay text');
  pass('naked numbers in tickets follow the single-repository project');

  // Chat: only a known repository qualifier links; naked and ambiguous numbers stay text.
  await page.goto(`${web.url}/#/conversations/C-${conv}`);
  const text = page.locator('.msg .text').filter({ hasText: 'see beta#5' });
  await text.waitFor();
  const links = await text.locator('a[href*="/pull/"]').evaluateAll(as => as.map(a => [a.textContent, (a as HTMLAnchorElement).href]));
  assert.deepEqual(links, [
    ['beta#5', pr('acme/beta', 5)], ['acme/widgets#7', pr('acme/widgets', 7)], ['other/widgets#8', pr('other/widgets', 8)], ['alpha#6', pr('acme/alpha', 6)],
  ]);
  assert.equal(await text.locator('a[href*="/tickets/T-1"]').count(), 1, 'ticket refs still link');
  assert.match(await text.innerText(), /widgets#9, nope#2, #3, item #4/, 'ambiguous, unknown and naked numbers stay plain text');
  pass('chat shorthand links only known repositories');
  assert.deepEqual(issues, []);
} finally { await browser.close(); web.close?.(); }
process.exit(0);

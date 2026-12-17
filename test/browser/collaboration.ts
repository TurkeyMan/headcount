// Normal Attention entry over two company-local databases. No runtime/provider or live data.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { callTool } from '../../src/tools.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';

const root = mkdtempSync(join(tmpdir(), 'collaboration-browser-'));
const seed = (name: string) => {
  const context = new CompanyContext(join(root, name), name), h = new Harness(new DB(context));
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'human', kind: 'human', position: 'manager' });
  h.hire({ handle: 'other', kind: 'human', position: 'manager' });
  h.hire({ handle: 'worker', kind: 'agent' });
  const by = h.staff('worker').id, human = h.staff('human').id;
  h.openConversation({ by, members: ['human'], message: `${name} ordinary DM` });
  const args = { members: ['human'], title: `${name} cable test`, message: `${name} goal: restore link. Need cable moves. First try port 3. See C-999.`, collaboration_id: 'cable', urgent: true };
  const open = (key = 'cable') => callTool({ h, staffId: by }, 'conv_open', { ...args, collaboration_id: key });
  const result = open(), id = Number(/C-(\d+)/.exec(String(result))![1]);
  assert.equal(open(), result);
  h.askDecision({ by, to: 'human', working_on: 'Checking collaboration alerts beside a pending operator decision in a disposable company.', why_yours: 'The fixture operator owns this port choice.', situation: 'Two ports are available in this isolated fixture.', question: `${name} choose port?`, options: ['Port 3','Port 4'] });
  h.askAssistance({ by, to: 'human', working_on: 'Checking collaboration beside an unresolved human assistance request.', summary: 'Inspect fixture output', instructions: 'Read the disposable output and confirm.' });
  registerCompany(h.db, { name, owner: 'human' });
  return { context, h, human, id, open };
};
const a = seed('alpha'), b = seed('beta');
const companies = openWebCompanies(a.h, 'human', { version: 2, revision: 'collaboration', companies: [a,b].map(c => ({ id: c.context.id, home: c.context.home, operator: 'human' })) });
let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(a.h, { me: 'human', port: 0, companies, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
try {
  const errors: string[] = [];
  const unread = (c: typeof a) => c.h.inbox(c.human, { limit: -1 });
  for (const width of [1280, 400]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
    await page.goto(web.url + '/c/alpha/#/decisions');
    const section = page.getByRole('region', { name: 'Collaboration alerts' });
    await section.getByRole('link', { name: `Open C-${a.id}`, exact: true }).waitFor();
    assert.equal(await section.locator('article').count(), 1, 'dedup creates one rendered alert');
    assert.equal(await section.locator('a').count(), 1, 'opener C-999 is never linked');
    assert.match(await section.innerText(), /alpha goal/);
    assert.ok(!(await section.innerText()).includes('beta goal'));
    const before = unread(a).map(n => n.id);
    if (process.env.COLLAB_EVIDENCE) {
      mkdirSync(process.env.COLLAB_EVIDENCE, { recursive: true });
      await section.screenshot({ path: join(process.env.COLLAB_EVIDENCE, `${width}-collaboration.png`) });
      await page.screenshot({ path: join(process.env.COLLAB_EVIDENCE, `${width}-attention.png`), fullPage: true });
    }
    await section.getByRole('link', { name: `Open C-${a.id}`, exact: true }).click();
    await page.waitForURL(`**/c/alpha/#/conversations/C-${a.id}`);
    await page.locator('main strong').getByText('alpha cable test', { exact: true }).waitFor();
    assert.deepEqual(unread(a).map(n => n.id), before, 'opening chat does not acknowledge notices');
    await page.goto(web.url + '/c/beta/#/decisions');
    await section.getByRole('link', { name: `Open C-${b.id}`, exact: true }).waitFor();
    assert.match(await section.innerText(), /beta goal/);
    assert.ok(!(await section.innerText()).includes('alpha goal'));
    const betaBefore = unread(b).map(n => n.id);
    await page.goto(web.url + '/c/alpha/#/decisions');
    await section.getByRole('button', { name: 'Mark displayed collaboration alerts read', exact: true }).waitFor();
    // Arrive after the displayed snapshot. The acknowledgment must leave it unread.
    a.open(`late-${width}`);
    await section.getByRole('button', { name: 'Mark displayed collaboration alerts read', exact: true }).click();
    await section.getByText('alpha goal', { exact: false }).waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="Collaboration alerts"]')?.querySelectorAll('article').length === 1);
    assert.equal(unread(a).filter(n => n.type === 'collaboration.requested').length, 1);
    assert.ok(unread(a).some(n => n.type === 'message.posted'), 'other notice types untouched');
    assert.deepEqual(unread(b).map(n => n.id), betaBefore, 'other company untouched');
    assert.equal(a.h.requests({ to: a.human }).length, 2, 'decision and help remain pending');
    // Reset collaboration notices for the next viewport only, after proving the race.
    a.h.markCollaborationRead(a.human, 1, Number.MAX_SAFE_INTEGER);
    a.id = Number(/C-(\d+)/.exec(String(a.open(`viewport-${width}`)))![1]);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('PASS normal Attention browser: desktop/narrow, one alert/action, authoritative chat, read/open vs bounded mark, company isolation, decision counts');
} finally {
  await browser.close(); await web.close(); companies.close();
  a.h.db.raw.close(); b.h.db.raw.close(); rmSync(root, { recursive: true, force: true });
}

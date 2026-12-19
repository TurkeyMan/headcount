// The Agent → Context tab lists a worker's live managed worktrees under their open tickets, in each company served
// together: repository, branch, a path that copies on click, the linked ticket and the state. Removed worktrees are
// left out, and a worker with none shows no Worktrees section.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createProjectsNormalFixture } from '../fixtures/projects-normal.ts';

const fixture = await createProjectsNormalFixture();
try {
  const companies = [['t252-alpha', fixture.alpha], ['t252-beta', fixture.companies.get('t252-beta')!.h]] as const;
  const at = new Date().toISOString();
  for (const [id, h] of companies) {
    const op = h.staff('operator');
    h.definePosition({ slug: 'builder', title: 'Builder', reports_to: 'manager' });
    const ada = h.hire({ handle: 'ada', kind: 'agent', position: 'builder' });
    h.hire({ handle: 'bo', kind: 'agent', position: 'builder' });
    const project = h.defineProject({ slug: 'wt', name: 'Worktrees', by: op.id }).id;
    const ticket = h.createTicket({ by: op.id, title: `Build in ${id}`, assignee: 'ada', project: 'wt' });
    h.db.run(`INSERT INTO forge_accounts (id,provider,authority,installation_id,generation,state,updated_at) VALUES (1,'github','github.com','1',1,'ok',?)`, at);
    h.db.run('INSERT INTO forge_account_repositories (account_id,repo_id,name,base) VALUES (?,?,?,?)', 1, '7', `acme/${id}`, 'main');
    const add = (path: string, branch: string, ticketId: number | null, removed: string | null = null) => h.db.insert(
      `INSERT INTO managed_worktrees (staff_id,session_id,project_id,ticket_id,account_id,repo_id,home,path,branch,base_ref,base,created_at,removed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, ada.id, 1, project, ticketId, 1, '7', 'D:\\homes\\S-1', path, branch, 'origin/main', 'a'.repeat(40), at, removed);
    add(`D:\\homes\\S-1\\${id}`, `ticket/T-${ticket}`, ticket);
    const scratch = add('D:\\homes\\S-1\\scratch', 'ada/scratch', null);
    h.db.run(`INSERT INTO managed_worktree_ops (op,staff_id,session_id,project_id,account_id,repo_id,worktree_id,state,created_at) VALUES ('remove',?,1,?,1,'7',?,'pending',?)`, ada.id, project, scratch, at);
    add('D:\\homes\\S-1\\gone', 'ada/gone', null, at);
  }
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    const errors: string[] = [];
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).__copied = text; } } });
    });
    await page.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort());

    for (const [id, h] of companies) {
      const base = `${fixture.url}/c/${id}/`, ticket = 'T-' + h.findTickets({ assignee: 'ada', open_only: true })[0].id;
      await page.goto(base + '#/team/ada/context');
      const card = page.locator('.card.worktrees:visible');
      await card.waitFor();
      assert.equal(await page.locator('h2:visible', { hasText: 'Worktrees' }).count(), 1, `${id}: one Worktrees heading`);
      const rows = card.locator('tr[data-worktree]');
      assert.deepEqual(await rows.evaluateAll(rs => rs.map(r => r.getAttribute('data-worktree'))), [id, 'scratch'], `${id}: removed worktree left out`);
      const cells = (name: string) => card.locator(`tr[data-worktree="${name}"] td`).allTextContents();
      assert.deepEqual(await cells(id), [`acme/${id}`, `ticket/${ticket}`, `D:\\homes\\S-1\\${id}`, ticket, 'active'], `${id}: worktree row`);
      assert.deepEqual(await cells('scratch'), [`acme/${id}`, 'ada/scratch', 'D:\\homes\\S-1\\scratch', 'none', 'removing'], `${id}: unticketed row being removed`);
      // The open-work card comes first, so the worktrees sit beside the tickets they serve.
      const order = await page.evaluate(() => [...document.querySelectorAll('h2')].filter(n => (n as HTMLElement).offsetParent).map(n => n.textContent));
      assert.equal(order.indexOf('Worktrees'), order.indexOf('Open work') + 1, `${id}: Worktrees follows Open work`);

      await card.locator(`tr[data-worktree="${id}"] button.path-ref`).click();
      assert.equal(await page.evaluate(() => (window as any).__copied), `D:\\homes\\S-1\\${id}`, `${id}: path copied`);
      await card.locator(`tr[data-worktree="${id}"] a`, { hasText: ticket }).click();
      await page.waitForURL(url => url.hash === `#/tickets/${ticket}`);

      await page.goto(base + '#/team/bo/context');
      await page.locator('h2:visible', { hasText: 'Open work' }).waitFor();
      // Ada also has an Open work heading. Wait for Bo's rendered contents.
      await page.getByText('Nothing open.', { exact: true }).waitFor();
      assert.equal(await page.locator('.card.worktrees:visible, h2:visible:text-is("Worktrees")').count(), 0, `${id}: no section without worktrees`);
    }
    assert.deepEqual(errors, []);
    console.log('PASS context worktrees: repository, branch, copyable path, ticket link and state in two companies; removed worktrees hidden; no section when empty');
  } finally { await browser.close(); }
} finally { await fixture.dispose(); }

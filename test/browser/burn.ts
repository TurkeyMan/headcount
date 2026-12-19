// T-304: the burn page and its entry points in the served production page, over a disposable ledger.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'headcount-burn-'));
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const shots = process.env.BURN_SCREENSHOTS;

try {
  const { Harness } = await import('../../src/harness.ts');
  const { startWeb } = await import('../fixtures/web-authenticated.ts');
  const h = new Harness();
  try {
    h.definePosition({ slug: 'operator', title: 'Operator', can_manage: true });
    h.hire({ handle: 'op', name: 'Operator', kind: 'human', position: 'operator' });
    h.hire({ handle: 'ada', name: 'Ada', kind: 'agent', position: 'operator' });
    const op = h.staff('op').id, ada = h.staff('ada').id;
    h.defineProject({ by: op, slug: 'alpha', name: 'Alpha' });
    const ticket = h.createTicket({ by: op, title: 'Burn ticket' });
    h.db.run("UPDATE tickets SET project_id=(SELECT id FROM projects WHERE slug='alpha') WHERE id=?", ticket);
    const key = h.defineAccount({ name: 'paid', provider: 'claude', kind: 'api_key_env', value: 'BURN_TEST_KEY' });
    const cx = h.defineAccount({ name: 'cx', provider: 'codex' });
    const now = Date.now(), at = (min: number) => new Date(now - min * 60_000).toISOString();
    const sid = h.db.insert("INSERT INTO sessions (staff_id,status,ticket_id,created_at,updated_at) VALUES (?,'done',?,?,?)", ada, ticket, at(0), at(0));
    const row = (runtime: string, model: string, account: number, min: number, cost: number | null, tin: number, tout: number, read: number) =>
      h.db.run(`INSERT INTO ledger (session_id,staff_id,ticket_id,runtime,model,account_id,cost_usd,tokens_in,tokens_out,cache_read,cache_write,at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, sid, ada, ticket, runtime, model, account, cost, tin, tout, read, 1000, at(min));
    for (let i = 0; i < 40; i++) {
      row('claude', 'claude-opus-5-5', key.id, i * 37, 0.1 + (i % 5) / 10, 2000, 800, 40_000);
      row('codex', 'gpt-6.1-sol', cx.id, i * 41 + 5, null, 50_000, 4000, 200_000);
    }
    // A worker on the host default (no account) whose turn reported a cost but no tokens.
    h.hire({ handle: 'bo', name: 'Bo', kind: 'agent', position: 'operator' });
    const bo = h.staff('bo').id;
    const bs = h.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", bo, at(0), at(0));
    h.db.run(`INSERT INTO ledger (session_id,staff_id,runtime,model,cost_usd,at) VALUES (?,?,'claude','claude-opus-5-5',0.7,?)`, bs, bo, at(3));
    let web!: ReturnType<typeof startWeb>;
    await new Promise<void>(onListening => { web = startWeb(h, { me: 'op', port: 0, onListening }); });
    try {
      const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
      try {
        for (const [width, height] of [[1280, 900], [400, 800]]) {
          const issues: string[] = [];
          const page = await browser.newPage({ viewport: { width, height } });
          page.on('pageerror', error => issues.push(error.message));
          await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

          await page.goto(web.url + '/#/burn', { timeout: 15_000 });
          const panel = page.locator('main section.burn');
          await panel.locator('.chart svg').waitFor({ timeout: 10_000 });
          assert.match(await panel.locator('h3').textContent() ?? '', /Company burn/);
          const tiles = await panel.locator('.tile').allTextContents();
          assert.equal(tiles.length, 4);
          assert.match(tiles[3], /All time/); assert.match(tiles[3], /SDK estimate/); assert.match(tiles[3], /Codex ≈\$/);
          const bars = await panel.locator('.chart path[data-series]').evaluateAll(ps => ps.map(p => [p.getAttribute('data-series'), p.getAttribute('fill')]));
          assert.ok(bars.some(([s]) => s === 'claude_api_key_usd'));
          assert.ok(bars.some(([s, f]) => s === 'codex_estimate_usd' && /^url\(#/.test(f!)), 'Codex estimate is hatched');
          assert.match(await panel.locator('.legend').textContent() ?? '', /API-equivalent estimate \(partial\)/);
          assert.match(await panel.locator('.legend').textContent() ?? '', /account basis unknown/);
          assert.match(await panel.textContent() ?? '', /no or deleted account \(basis unknown\) \$0\.70/);
          await panel.locator('details summary', { hasText: 'By staff' }).click();
          const boRow = panel.locator('details tr', { has: page.locator('a[href="#/team/bo"]') });
          assert.match(await boRow.textContent() ?? '', /unknown/, 'a row with no reported tokens says unknown');
          // hover tooltip on a bucket with turns
          await panel.locator('.chart rect[data-bucket]').last().hover();
          assert.match(await panel.locator('.tip').textContent() ?? '', /turn/);
          // breakdown links to the project's burn
          const projectLink = panel.locator('details table a[href="#/burn/P%3Aalpha"]');
          assert.equal(await projectLink.count(), 1);
          // window and measure switches
          await panel.getByRole('button', { name: 'Hour' }).click();
          await panel.locator('.seg button[aria-pressed="true"]', { hasText: 'Hour' }).waitFor();
          await panel.getByRole('button', { name: 'Tokens' }).click();
          await panel.locator('.chart path[data-series="cache_read"]').first().waitFor({ timeout: 5000 });
          assert.match(await panel.locator('.legend').textContent() ?? '', /Cache read/);
          await panel.locator('details summary', { hasText: 'Table view' }).click();
          assert.ok(await panel.locator('details table tr').count() > 1, 'table view lists buckets');
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(overflow <= 1, `no horizontal page overflow at ${width}px (got ${overflow})`);
          if (shots) await page.screenshot({ path: join(shots, `burn-company-${width}.png`), fullPage: true });

          // project scope through the breakdown link
          await panel.getByRole('button', { name: 'All time' }).click();
          await panel.locator('details table a[href="#/burn/P%3Aalpha"]').click();
          await page.waitForFunction(() => location.hash === '#/burn/P%3Aalpha');
          await panel.getByRole('heading', { name: 'Burn · Alpha', exact: true }).waitFor({ timeout: 10_000 });
          await panel.locator('.chart svg').waitFor({ timeout: 10_000 });
          assert.match(await page.locator('main section.burn').textContent() ?? '', /current project/);

          // ticket entry point
          await page.goto(web.url + `/#/tickets/T-${ticket}`, { timeout: 15_000 });
          const tlink = page.locator(`a.chip[href="#/burn/T-${ticket}"]`);
          await tlink.waitFor({ state: 'attached', timeout: 10_000 });
          await page.goto(web.url + `/#/burn/T-${ticket}`);
          await panel.getByRole('heading', { name: `Burn · T-${ticket} Burn ticket`, exact: true }).waitFor({ timeout: 10_000 });
          await panel.locator('.chart svg').waitFor({ timeout: 10_000 });
          assert.match(await page.locator('main section.burn h3').textContent() ?? '', new RegExp(`T-${ticket}`));

          // worker and session entry points (Session tab)
          await page.goto(web.url + '/#/team/ada/session', { timeout: 15_000 });
          await page.locator(`a.chip[href="#/burn/S-${sid}"]`).waitFor({ state: 'attached', timeout: 10_000 });
          assert.equal(await page.locator('a.chip[href="#/burn/%40ada"]').count(), 1);
          await page.goto(web.url + '/#/burn/%40ada');
          await panel.getByRole('heading', { name: 'Burn · @ada', exact: true }).waitFor({ timeout: 10_000 });
          await panel.locator('.chart svg').waitFor({ timeout: 10_000 });
          if (shots) await page.screenshot({ path: join(shots, `burn-worker-${width}.png`), fullPage: true });
          await page.goto(web.url + `/#/burn/S-${sid}`);
          await panel.getByRole('heading', { name: `Burn · S-${sid}`, exact: true }).waitFor({ timeout: 10_000 });
          await panel.locator('.chart svg').waitFor({ timeout: 10_000 });
          assert.deepEqual(issues, []);
          await page.close();
        }
      } finally { await browser.close(); }
    } finally { await web.close(); }
  } finally { h.db.raw.close(); }
  console.log('burn browser: ok');
} finally { rmSync(home, { recursive: true, force: true }); }

// Reassign on the ticket view, in a real browser: the Serve company, a company this Serve schedules, and a mounted company it
// does not schedule. Each has the same staff, pool and ticket so local IDs collide; every write must land in its own company.
// The dialog moves the ticket to a current member or to nobody, shows a server refusal beside its form, and spawns a fresh pool
// worker onto the ticket wherever this Serve runs the company's agents.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { registerCompany } from '../../src/company-registration.ts';
import { openWebCompanies } from '../../src/web-companies.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-ticket-reassign-browser-'));
const NAMES: Record<string, string> = { headcount: 'Headcount', openwatt: 'OpenWatt', beautifulcode: 'BeautifulCode' };
const opus = 'claude-opus-5-5';
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

function company(id: string) {
  const context = new CompanyContext(join(root, id), id), h = new Harness(new DB(context));
  h.setAccountUsage(h.account('claude').id, { ok: true, checked_at: new Date().toISOString(), default_model: opus, models: [{ id: opus, default: true }], windows: [] });
  h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
  h.hire({ handle: 'operator', name: `${NAMES[id]} operator`, kind: 'human', position: 'manager' });
  h.definePosition({ slug: 'lead', title: 'Lead', reports_to: 'manager' });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager', worker_models: [opus] });
  h.hire({ handle: 'ada', name: 'Ada', kind: 'agent', position: 'coder', manager: 'operator' });
  h.hire({ handle: 'ben', name: 'Ben', kind: 'agent', position: 'lead' });
  h.hire({ handle: 'cy', name: 'Cy', kind: 'agent', position: 'coder', manager: 'operator' });
  const by = h.staff('operator').id;
  h.createTicket({ by, title: `Fix ${NAMES[id]} login`, label: 'login', assignee: 'ada' });
  h.createTicket({ by, title: `Tidy the ${NAMES[id]} settings page` });
  registerCompany(h.db, { name: NAMES[id], owner: 'operator' });
  return { context, h };
}

const headcount = company('headcount'), openwatt = company('openwatt'), beautifulcode = company('beautifulcode');
openwatt.h.db.raw.close(); beautifulcode.h.db.raw.close();
const companies = openWebCompanies(headcount.h, 'operator', { version: 2, revision: 'reassign-v1', companies: [
  { id: 'headcount', home: headcount.context.home, operator: 'operator' },
  { id: 'openwatt', home: openwatt.context.home, operator: 'operator' },
  { id: 'beautifulcode', home: beautifulcode.context.home, operator: 'operator' }] });
const bcRun = new Harness(new DB(beautifulcode.context));   // as the Serve's scheduler holds it
let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => {
  web = startWeb(headcount.h, { me: 'operator', port: 0, companies, onListening, scheduled: id => id === 'beautifulcode' ? bcRun : undefined });
});
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const issues: string[] = [];
let page!: Page;
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', error => issues.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
  const harness = (id: string) => id === 'headcount' ? headcount.h : id === 'beautifulcode' ? bcRun : companies.get(id)!.h;
  const snapshot = (h: Harness) => JSON.stringify([h.db.all('SELECT id, assignee_id FROM tickets ORDER BY id'), h.db.all('SELECT handle, status FROM staff ORDER BY id'),
    h.db.all('SELECT staff_id, status FROM sessions ORDER BY id')]);
  const others = (id: string) => Object.keys(NAMES).filter(other => other !== id).map(other => snapshot(harness(other)));
  const ticket = page.locator('.tk');
  const open = async (id: string, ref: string, assignee: string) => {
    await page.goto(`${web.url}/c/${id}/#/tickets/${ref}`);
    await ticket.locator('.meta .chip').first().filter({ hasText: assignee }).waitFor();
    await ticket.getByRole('button', { name: 'Reassign…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Reassign ' + ref });
    await dialog.waitFor();
    return { dialog, pick: dialog.getByRole('form', { name: 'Assign to a current member' }), spawn: dialog.getByRole('form', { name: 'Spawn in pool' }) };
  };
  // Submit and expect the dialog to close; a refusal fails here with the message the dialog shows.
  const submit = async (dialog: ReturnType<Page['locator']>, form: ReturnType<Page['locator']>, button: string) => {
    await form.getByRole('button', { name: button }).click();
    const refusal = form.getByRole('alert').filter({ hasText: /\S/ });
    await Promise.race([dialog.waitFor({ state: 'detached' }), refusal.waitFor()]);
    if (await dialog.count()) assert.fail(`${button} was refused: ${await refusal.textContent()}`);
  };

  for (const id of ['headcount', 'beautifulcode', 'openwatt']) {
    const h = harness(id), untouched = others(id), assignee = (ref: number) => h.ticket(ref).assignee_id && h.staff(h.ticket(ref).assignee_id!).handle;

    // The picker lists current members with their role and state, marks the current assignee, and leaves autofill off.
    let d = await open(id, 'T-1', '@ada');
    const who = d.pick.getByLabel('Assign to');
    assert.equal(await who.evaluate(e => e === document.activeElement), true, 'the picker has focus');
    assert.equal(await who.inputValue(), 'ada');
    const options = await who.locator('option').allTextContents();
    assert.equal(options[0], 'Nobody (unassigned)');
    assert.ok(options.some(o => /^Ada \(@ada\) · Coder pool · .+ · current$/.test(o)), options.join('\n'));
    assert.ok(options.some(o => /^Ben \(@ben\) · Lead · /.test(o)), options.join('\n'));
    assert.ok(options.some(o => /^.+ operator \(@operator\) · Manager · /.test(o)), options.join('\n'));
    assert.deepEqual(await who.locator('optgroup').evaluateAll(groups => groups.map(g => g.getAttribute('label'))), ['Agents', 'People']);
    assert.deepEqual(await who.evaluate(e => [e.getAttribute('autocomplete'), e.getAttribute('data-lpignore'), e.getAttribute('data-1p-ignore')]), ['off', 'true', 'true']);
    await d.pick.getByRole('button', { name: 'Reassign' }).click();
    await d.pick.getByRole('alert').filter({ hasText: 'T-1 is already assigned to @ada.' }).waitFor();

    // A refusal from the server stays beside the form: Cy was retired after the dialog opened.
    h.retireWorker(h.staff('operator').id, 'cy');
    await who.selectOption('cy');
    await d.pick.getByRole('button', { name: 'Reassign' }).click();
    await d.pick.getByRole('alert').filter({ hasText: '@cy cannot take new work after retirement' }).waitFor();
    assert.equal(assignee(1), 'ada');

    // Reassign to another member, then to nobody.
    await who.selectOption('ben');
    await submit(d.dialog, d.pick, 'Reassign');
    assert.equal(assignee(1), 'ben');
    await ticket.locator('.meta .chip').first().filter({ hasText: '@ben' }).waitFor();
    d = await open(id, 'T-1', '@ben');
    await d.pick.getByLabel('Assign to').selectOption('');
    await submit(d.dialog, d.pick, 'Reassign');
    assert.equal(h.ticket(1).assignee_id, null);
    await ticket.locator('.meta .chip').first().filter({ hasText: 'unassigned' }).waitFor();
    pass(`${NAMES[id]}: Reassign lists members with role and state, refuses no-ops and server refusals in place, reassigns and unassigns`);

    // Spawn in pool: wherever this Serve runs the company's agents, a new Coder worker takes the ticket in one step.
    d = await open(id, 'T-2', 'unassigned');
    if (id === 'openwatt') {
      await d.spawn.getByText('Workers cannot be spawned for this company').waitFor();
      assert.equal(await d.spawn.getByRole('button').count(), 0);
      await d.dialog.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(h.ticket(2).assignee_id, null);
      pass(`${NAMES[id]}: Spawn in pool explains that this Serve does not run the company's agents`);
    } else {
      await d.spawn.getByText('This ticket has no short label').waitFor();
      assert.deepEqual(await d.spawn.getByLabel('Pool').locator('option').allTextContents(), ['Coder']);
      const account = d.spawn.locator('select').nth(1);
      await account.waitFor();
      assert.match(await account.locator('option').first().textContent() ?? '', /Automatic/);
      await submit(d.dialog, d.spawn, 'Spawn onto T-2');
      assert.equal(assignee(2), 'coder-t2');
      const worker = h.staff('coder-t2');
      assert.deepEqual([worker.kind, worker.account_id, worker.model], ['agent', null, null], 'Automatic pins nothing on the worker');
      assert.equal(h.db.get<{ status: string }>('SELECT status FROM sessions WHERE staff_id=? ORDER BY id DESC LIMIT 1', worker.id)?.status, 'queued',
        'the worker waits for its own company\'s Host');
      await ticket.locator('.meta .chip').first().filter({ hasText: '@coder-t2' }).waitFor();
      // A chosen account and model are pinned on the new worker; the ticket's label names it.
      d = await open(id, 'T-1', 'unassigned');
      assert.equal(await d.spawn.getByText('This ticket has no short label').count(), 0);
      await d.spawn.locator('select').nth(1).selectOption('claude');
      await d.spawn.locator('input[list]').fill(opus);
      await submit(d.dialog, d.spawn, 'Spawn onto T-1');
      const pinned = h.staff('coder-t1');
      assert.deepEqual([assignee(1), pinned.name, pinned.account_id, pinned.model], ['coder-t1', 'Coder · T-1 login', h.account('claude').id, opus]);
      pass(`${NAMES[id]}: Spawn in pool hires a Coder worker onto the ticket with Automatic or a chosen account and model`);
    }
    assert.deepEqual(others(id), untouched, 'the other companies are unchanged');
  }
  assert.deepEqual(issues, []);
} catch (error) {
  if (process.env.FAILURE_DIR) await page?.screenshot({ path: join(process.env.FAILURE_DIR, 'ticket-reassign-failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await web.close();
  bcRun.db.raw.close();
  headcount.h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`ticket-reassign: ${groups} groups passed`);

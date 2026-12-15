// T-291: a recovery-held session in a real browser, on a disposable fixture (no models, no live home). The team row, the
// details dialog, the Session tab (picker and banner) show "held for recovery", never "working", and the urgent
// host.recovery_held notice in the manager's inbox links to the held worker.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { seedModelCatalog } from '../fixtures/model-catalog.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-recovery-hold-browser-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { Harness } = await import('../../src/harness.ts');
const { Host } = await import('../../src/host.ts');
const { fixtureHostOwnership } = await import('../../src/host-ownership.ts');
const { startWeb } = await import('../../src/web.ts');

const h = new Harness();
seedModelCatalog(h, 'claude', 'claude-opus-5-5');
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'manu', kind: 'human', position: 'manager' });
h.hire({ handle: 'cody', name: 'Cody', kind: 'agent', position: 'coder', manager: 'manu' });
const sid = h.queuePrompt(h.staff('cody').id, 'work before the crash');
h.db.run("UPDATE sessions SET status='running', active_prompt=? WHERE id=?", JSON.stringify({ text: 'active before crash', convs: [] }), sid);
// First start with no previous owner record: missing proof, so the running row is held.
const host = new Host(h, { maxConcurrent: 0, debounceMs: 0, log: () => {} });
host['usageDue'] = Infinity;
host.start(fixtureHostOwnership(h.context));
assert.ok(h.db.get('SELECT 1 FROM host_recovery_holds WHERE session_id=?', sid), 'fixture is held');

let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'manu', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = []; page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());

  await page.goto(web.url + '/#/team');
  const row = page.locator('.person[data-handle="cody"]');
  await row.waitFor({ timeout: 10_000 });
  assert.equal(await row.locator('.row-state').innerText(), 'held for recovery');
  assert.equal(await row.locator('.row-state.recovery_held').count(), 1);
  assert.doesNotMatch(await row.innerText(), /working/);
  pass('team row: "held for recovery", not working');

  await row.locator('button.row-info').click();
  const details = page.locator('dialog.person-details');
  await details.waitFor();
  const text = await details.innerText();
  assert.match(text, new RegExp(`Recovery hold\\s+S-${sid} since .*\\(missing\\).*Release: harness hold-release S-${sid}`, 's'));
  await details.locator('button').first().click();
  pass('details dialog: recovery hold with session, proof and the release command');

  await page.goto(web.url + '/#/team/cody/session');
  const banner = page.locator('b.recovery-hold');
  await banner.waitFor({ timeout: 10_000 });
  assert.match(await banner.innerText(), new RegExp(`Held for recovery since .*\\(missing\\).*harness hold-release S-${sid}`));
  const option = await page.locator('select option').first().innerText();
  assert.match(option, new RegExp(`^S-${sid} · held for recovery · 0 turns`));
  pass('Session tab: picker says held for recovery; banner explains the hold and the release command');

  await page.goto(web.url + '/#/inbox');
  const notice = page.locator(`text=/Host recovery held S-${sid}/`).first();
  await notice.waitFor({ timeout: 10_000 });
  const link = notice.locator('xpath=ancestor-or-self::*[.//a[@href="#/team/cody"]][1]').locator('a[href="#/team/cody"]').first();
  assert.equal(await link.count(), 1, 'the notice links to the held worker');
  await link.click();
  await page.waitForURL(/#\/team\/cody/);
  pass('inbox: the urgent notice names the session and links to the held worker');

  assert.deepEqual(errors, [], 'no page errors');
} finally {
  await browser.close(); await web.close();
  host['stopping'] = true; clearInterval(host['timer']);
  h.db.raw.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`all ${groups} recovery hold browser groups passed`);

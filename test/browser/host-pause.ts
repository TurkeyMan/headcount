// T-266: the sidebar's global pause in a real browser, on a disposable fixture. A manager pauses (confirm dismissed, then
// accepted) and resumes; the banner, the button and the persisted hold (database and /api/state) follow. A company manager without
// Serve administration rights sees the banner but no button, and the tool refuses them.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const root = mkdtempSync(join(tmpdir(), 'headcount-host-pause-browser-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../fixtures/web-authenticated.ts');

const h = new Harness();
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'manu', kind: 'human', position: 'manager' });
h.hire({ handle: 'viewer', kind: 'human', position: 'manager' });
h.hire({ handle: 'cody', name: 'Cody', kind: 'agent', position: 'coder', manager: 'manu' });

let web!: ReturnType<typeof startWeb>, viewer!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'manu', port: 0, onListening }); });
await new Promise<void>(onListening => { viewer = startWeb(h, { me: 'viewer', port: 0, onListening, fixtureServerAdmin: false }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = []; page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => new URL(route.request().url()).origin === web.url ? route.continue() : route.abort());
  await page.goto(web.url + '/#/team');
  const button = page.locator('#hoststate button.host-pause');
  const banner = page.locator('#hoststate .host-paused');
  const state = async (url: string) => (await (await fetch(url + '/api/state')).json()) as { host_paused: { paused_by: string } | null };
  await button.waitFor({ timeout: 10_000 });
  assert.equal(await button.innerText(), 'Pause all agents');
  assert.equal(await banner.count(), 0, 'no banner while running');

  // confirm dismissed: nothing changes
  const dialogs: string[] = [];
  page.once('dialog', d => { dialogs.push(d.message()); void d.dismiss(); });
  await button.click();
  await page.waitForTimeout(500);
  assert.match(dialogs[0] ?? '', /Pause all agents\? Turns in progress finish/);
  assert.equal(h.hostHold(), undefined, 'a dismissed confirmation does not pause');
  assert.equal(await button.innerText(), 'Pause all agents');
  pass('dismissed confirmation leaves the host running');

  // confirm accepted: the hold is persisted and the page shows it at once
  page.once('dialog', d => void d.accept());
  await button.click();
  await banner.waitFor({ timeout: 10_000 });
  assert.match(await banner.innerText(), /nothing new is delivered until resumed \(by @manu\)/);
  assert.equal(await button.innerText(), 'Resume all agents');
  assert.equal(h.hostHold()?.paused_by, 'manu', 'the hold is in the database');
  assert.equal((await state(web.url)).host_paused?.paused_by, 'manu', '/api/state reports it');
  pass('pause: confirmation, banner, button flips, hold persisted (database and API)');

  // two-phase: only the host confirms (no host runs in this fixture), so the banner says "Pausing", not "paused", until it does
  await page.locator('#hoststate .host-paused[data-confirmed="0"]').waitFor({ timeout: 10_000 });
  assert.match(await banner.innerText(), /^Pausing all agents \(confirmed when the host runs\)/);
  assert.equal(h.hostHold()?.confirmed_at, null, 'the web tool did not confirm it');
  assert.equal(await button.innerText(), 'Resume all agents', 'a pending pause can be resumed');
  assert.equal(h.confirmHostHold(), true);   // what the host's tick does once nothing is in flight
  await page.locator('#hoststate .host-paused[data-confirmed="1"]').waitFor({ timeout: 10_000 });
  assert.match(await banner.innerText(), /^All agents paused\./);
  pass('pausing → paused banner follows the host confirmation');

  // a company manager without Serve administration rights: banner, no button; the tool refuses them
  const other = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  other.on('pageerror', e => errors.push(String(e)));
  await other.goto(viewer.url + '/#/team');
  await other.locator('#hoststate .host-paused').waitFor({ timeout: 10_000 });
  assert.equal(await other.locator('#hoststate button.host-pause').count(), 0, 'no pause control without Serve administration rights');
  const refused = await fetch(viewer.url + '/api/tool/host_pause', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused: false }) });
  const refusal = await refused.text();
  assert.ok(refused.status === 403 && /Serve administrator required/.test(refusal), `the tool requires a Serve administrator: ${refused.status} ${refusal}`);
  assert.ok(h.hostHold(), 'still paused');
  pass('company manager without Serve administration rights sees the banner but cannot change the hold');

  // resume: no confirmation; the banner goes and the hold is removed
  let asked = false; page.once('dialog', d => { asked = true; void d.accept(); });
  await button.click();
  await page.waitForFunction(() => document.querySelector('#hoststate button.host-pause')?.textContent === 'Pause all agents', null, { timeout: 10_000 });
  assert.equal(asked, false, 'resume needs no confirmation');
  assert.equal(await banner.count(), 0, 'the banner is gone');
  assert.equal(h.hostHold(), undefined);
  assert.equal((await state(web.url)).host_paused, null);
  await other.locator('#hoststate .host-paused').waitFor({ state: 'detached', timeout: 10_000 });
  pass('resume: banner gone for everyone, hold removed');
  assert.deepEqual(errors, [], 'no page errors');
} finally {
  await browser.close();
  await web.close(); await viewer.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

// T-237: the worker menu's Delete in a real browser, on a disposable fixture. Covers the clean path and a partial purge whose
// leftovers must stay on screen (the worker is gone afterwards, so the dialog is the operator's one view of them).
// T-275: Delete is one step (an active idle worker is retired and deleted together) and a plain click-through, no typed handle.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const root = mkdtempSync(join(tmpdir(), 'headcount-worker-delete-browser-'));
const elsewhere = mkdtempSync(join(tmpdir(), 'headcount-worker-delete-elsewhere-'));
process.env.HARNESS_HOME = root;
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('../fixtures/web-authenticated.ts');

const h = new Harness();
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'manu', kind: 'human', position: 'manager' });
const manu = h.staff('manu').id;
const busy = h.hire({ handle: 'busy-coder', name: 'Busy coder', kind: 'agent', position: 'coder', manager: 'manu' });
h.hire({ handle: 'idle-coder', name: 'Idle coder', kind: 'agent', position: 'coder', manager: 'manu' });
const blocked = h.hire({ handle: 'blocked-coder', name: 'Blocked coder', kind: 'agent', position: 'coder', manager: 'manu' });
const openTicket = h.createTicket({ by: manu, title: 'Still with blocked-coder' });
h.db.run('UPDATE tickets SET assignee_id=? WHERE id=?', blocked.id, openTicket);   // direct: assignment would queue a session
const clean = h.hire({ handle: 'old-coder', name: 'Old coder', kind: 'agent', position: 'coder', manager: 'manu' });
const messy = h.hire({ handle: 'messy-coder', name: 'Messy coder', kind: 'agent', position: 'coder', manager: 'manu' });
const conv = h.openConversation({ by: manu, members: ['old-coder'], message: 'Hi @old-coder' });
h.post(conv, clean.id, 'I did the thing');
// messy-coder's session home sits behind a link under the homes folder: removal must be refused and reported, not followed.
mkdirSync(join(elsewhere, 'S-9-messy-coder'), { recursive: true });
writeFileSync(join(elsewhere, 'S-9-messy-coder', 'keep.txt'), 'outside the homes folder');
mkdirSync(h.context.homesDir, { recursive: true });
symlinkSync(elsewhere, join(h.context.homesDir, 'linked'), 'junction');
const at = new Date().toISOString();
h.db.run(`INSERT INTO sessions (staff_id,status,home_dir,created_at,updated_at,ended_at) VALUES (?,?,?,?,?,?)`,
  messy.id, 'done', join(h.context.homesDir, 'linked', 'S-9-messy-coder'), at, at, at);
for (const w of [clean, messy]) { h.takeNotices(w.id); h.retireWorker(manu, w.handle); }
const idleAt = new Date().toISOString();
h.db.run(`INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,?,?,?)`, busy.id, 'running', idleAt, idleAt);   // a turn in progress
for (const handle of ['idle-coder', 'blocked-coder']) h.takeNotices(h.staff(handle).id);

let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'manu', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = []; page.on('pageerror', e => errors.push(String(e)));
  await page.goto(web.url + '/#/team');
  const menuOf = async (handle: string) => {
    const row = page.locator(`.person[data-handle="${handle}"]`);
    await row.hover(); await row.locator('.more').click();
    return (await page.locator('.menu button').allInnerTexts()).map(t => t.split('\n')[0]);
  };

  // a working worker: Delete is last, after Retire, and waits for the turn like Retire; the danger items keep the menu's own background
  const items = await menuOf('busy-coder');
  assert.deepEqual(items.slice(-2), ['Retire…', 'Delete…']);
  const del = page.locator('.menu button', { hasText: 'Delete…' });
  assert.equal(await del.isDisabled(), true);
  assert.match(await del.innerText(), /Available once the turn in progress finishes/);
  assert.equal(await del.evaluate(b => getComputedStyle(b).backgroundColor), 'rgba(0, 0, 0, 0)', 'menu item is not a filled button');
  await page.keyboard.press('Escape');
  pass('working worker: Delete… last after Retire…, unavailable until the turn finishes, readable');

  // T-275 one step: an active idle worker, no Retire first and no typed handle; one click deletes them
  assert.deepEqual((await menuOf('idle-coder')).slice(-2), ['Retire…', 'Delete…']);
  await page.locator('.menu button', { hasText: 'Delete…' }).click();
  let dialog = page.locator('dialog.menu-dialog.delete');
  await dialog.waitFor();
  assert.equal(await dialog.locator('input').count(), 0, 'nothing to type');
  assert.match(await dialog.innerText(), /They are retired first/);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel', 'Cancel has focus');
  let go = dialog.locator('button[type=submit]');
  assert.equal(await go.isDisabled(), false);
  await go.click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.person[data-handle="idle-coder"]').count(), 0);
  assert.ok(h.db.get("SELECT 1 FROM staff WHERE handle LIKE 'deleted-worker-%' AND name='Deleted worker'"), 'deleted in the database');
  pass('active idle worker: one click-through retires and deletes; row removed');

  // a refusal: an active worker still on an open ticket; the dialog says what to resolve and nothing changes
  await menuOf('blocked-coder');
  await page.locator('.menu button', { hasText: 'Delete…' }).click();
  dialog = page.locator('dialog.menu-dialog.delete');
  await dialog.locator('button[type=submit]').click();
  await dialog.locator('.err', { hasText: `open ticket T-${openTicket}` }).waitFor();
  assert.match(await dialog.locator('.err').innerText(), /Reassign it or close it before deleting them/);
  assert.equal(h.staff('blocked-coder').admin_retired_at, null, 'not retired either');
  await dialog.locator('button', { hasText: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.person[data-handle="blocked-coder"]').count(), 1);
  pass('refusal: open ticket named in the dialog; worker neither retired nor deleted');

  // a retired worker: menu holds only Delete; a plain click-through; a clean purge closes the dialog
  await page.locator('details.finished summary').click();
  assert.deepEqual(await menuOf('old-coder'), ['Delete…']);
  await page.locator('.menu button', { hasText: 'Delete…' }).click();
  dialog = page.locator('dialog.menu-dialog.delete');
  await dialog.waitFor();
  assert.equal(await dialog.locator('input').count(), 0, 'nothing to type');
  assert.doesNotMatch(await dialog.innerText(), /retired first/);
  go = dialog.locator('button[type=submit]');
  await go.click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.person[data-handle="old-coder"]').count(), 0);
  pass('retired worker: click-through, clean purge closes the dialog and removes the row');

  // a partial purge: the dialog stays open with what was left and how to finish safely; nothing is retried
  assert.deepEqual(await menuOf('messy-coder'), ['Delete…']);
  await page.locator('.menu button', { hasText: 'Delete…' }).click();
  dialog = page.locator('dialog.menu-dialog.delete');
  await dialog.locator('button[type=submit]').click();
  await dialog.locator('h2', { hasText: 'deleted, with files left over' }).waitFor();
  const report = await dialog.innerText();
  assert.match(report, /records were deleted \(now @deleted-worker-\d+\)/);
  assert.match(report, /Could not be removed/);
  assert.match(report, /S-9-messy-coder/);
  assert.match(report, /resolves outside/);
  assert.match(report, /Deleting again is not possible/);
  assert.match(report, /remove a link itself/);
  assert.equal(await dialog.locator('button[type=submit]').count(), 0, 'no way to repeat the deletion from here');
  assert.equal(await page.locator('.person[data-handle="messy-coder"]').count(), 0, 'the worker is already gone');
  await page.waitForTimeout(3000);   // survives the sidebar's polling refresh
  assert.equal(await dialog.isVisible(), true, 'the report stays until the operator closes it');
  await dialog.locator('button', { hasText: 'Close' }).click();
  await dialog.waitFor({ state: 'detached' });
  pass('partial purge: leftovers and the recovery route stay on screen until closed; no retry offered');

  // their message now reads "Deleted worker", never the old handle or the tombstone handle
  await page.goto(web.url + `/#/conversations/C-${conv}`);
  await page.locator('.msg').nth(1).waitFor();
  const who = (await page.locator('.msg .who').allInnerTexts()).map(t => t.split('\n')[0]);
  assert.ok(who.some(t => t.startsWith('Deleted worker')), who.join(' | '));
  assert.ok(!who.some(t => /old-coder|deleted-worker-/.test(t)));
  pass('history: the deleted author renders as "Deleted worker"');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await web.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true });
}
console.log('worker-delete browser: all passed');

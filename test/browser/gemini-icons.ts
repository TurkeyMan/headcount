// Gemini models get their own mark in the People list, not the generic warning diamond, with the model name and
// state in the accessible label. Antigravity base IDs (gemini-4-neon) and level-suffixed IDs (gemini-4-neon-high)
// both match; a model Antigravity serves from another family keeps its own mark. No Host, provider or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-gemini-icons-browser-'));
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];

const h = new Harness(new DB(new CompanyContext(join(root, 'icons'), 'icons')));
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'workers', title: 'Worker pool', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'operator', name: 'Operator', kind: 'human', position: 'manager' });
const at = new Date().toISOString();
const models: Record<string, [string, string]> = {
  base: ['gemini-4-neon', 'gemini'],
  leveled: ['gemini-4-neon-high', 'gemini'],
  pro: ['gemini-3-pro', 'gemini'],
  claude: ['claude-opus-5-5', 'claude'],
  other: ['mystery-model', 'gemini'],
};
for (const [handle, [model, runtime]] of Object.entries(models)) {
  h.hire({ handle, name: `${handle} worker`, kind: 'agent', position: 'workers' });
  h.db.insert('INSERT INTO sessions (staff_id,status,model,runtime,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    h.staff(handle).id, 'idle', model, runtime, at, at);
}
let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const errors: string[] = [];

try {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(web.url + '/#/team/base/activity');
  await page.locator('#team .person[data-handle="other"] .model').waitFor();
  const icon = async (handle: string) => page.locator(`#team .person[data-handle="${handle}"] .model`).evaluate(n => ({
    label: n.getAttribute('aria-label'), role: n.getAttribute('role'), mark: n.querySelector('.model-mark')!.getAttribute('d')!,
  }));
  const gemini = (await icon('base')).mark, diamond = (await icon('other')).mark, claude = (await icon('claude')).mark;
  assert.match(gemini, /^M8 1c\.6 4\.4/, 'the Gemini mark is the four-point sparkle');
  assert.match(diamond, /^M8 2l6 6/, 'a model of no known family keeps the generic diamond');
  assert.notEqual(claude, gemini);
  for (const handle of ['base', 'leveled', 'pro']) {
    const i = await icon(handle);
    assert.equal(i.mark, gemini, `${handle}: Gemini mark`);
    assert.equal(i.role, 'img');
    assert.ok(i.label!.startsWith(models[handle][0]), `${handle}: accessible label names the model: ${i.label}`);
  }
  assert.equal((await icon('other')).mark, diamond);
  assert.deepEqual(errors, []);
  console.log('ok gemini icons');
} finally {
  await browser.close();
  web.close();
  h.db.raw.close();
  rmSync(root, { recursive: true, force: true });
}

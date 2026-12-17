// People sidebar cache warmth: compact coloured text in an outlined pill, in Chromium over a disposable home.
// Four idle workers with long names cover a timer (warm), an untimed estimate (likely warm), an elapsed TTL (cold) and no
// evidence (blank). Each state reads as words, so colour is never the only signal, and the tooltip and accessible name keep
// the confidence. Checked at desktop width and in the 400px touch drawer, and for 4.5:1 text contrast on plain, hovered
// and selected rows in both light and dark themes. No Host, provider or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { CompanyContext } from '../../src/company.ts';
import { DB } from '../../src/db.ts';
import { Harness } from '../../src/harness.ts';
import { startWeb } from '../fixtures/web-authenticated.ts';

const root = mkdtempSync(join(tmpdir(), 'headcount-sidebar-warmth-browser-'));
for (const k of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[k];
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups} ${name}`);

const h = new Harness(new DB(new CompanyContext(join(root, 'warmth'), 'warmth')));
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.definePosition({ slug: 'workers', title: 'Worker pool', kind: 'worker', reports_to: 'manager' });
h.hire({ handle: 'operator', name: 'Operator', kind: 'human', position: 'manager' });
const long = 'with a deliberately long display name that must not be squeezed';
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
/** An idle session whose newest ledger row made a model call `min` minutes ago (or no row at all when min is null). */
function worker(handle: string, runtime: 'claude' | 'codex', min: number | null, split: { w5?: number; w1h?: number; read?: number }) {
  h.hire({ handle, name: `${handle} worker ${long}`, kind: 'agent', position: 'workers' });
  const id = h.staff(handle).id, at = ago(min ?? 1);
  const sid = h.db.insert('INSERT INTO sessions (staff_id,status,model,runtime,created_at,updated_at) VALUES (?,?,?,?,?,?)', id, 'idle', runtime === 'codex' ? 'gpt-5-codex' : 'claude-sonnet-4-5', runtime, at, at);
  if (min !== null) h.db.run(`INSERT INTO ledger (session_id,staff_id,runtime,tokens_in,tokens_out,cache_read,cache_write,cache_write_5m,cache_write_1h,started_at,last_call_at,at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, sid, id, runtime, 100, 50, split.read ?? 0, (split.w5 ?? 0) + (split.w1h ?? 0), split.w5 ?? null, split.w1h ?? null, at, at, at);
}
worker('timer', 'claude', 24, { w1h: 4000, read: 9000 });   // 1h TTL observed, 36m left
worker('likely', 'codex', 3, { read: 9000 });               // untimed estimate
worker('chilled', 'claude', 90, { w5: 4000 });              // 5m TTL long gone
worker('unseen', 'claude', null, {});                       // no evidence: blank
const expect: Record<string, { text: string; state: string; name: RegExp; tip: RegExp } | null> = {
  timer: { text: '36m', state: 'warm', name: /probably warm for about 36m, 1h TTL observed/, tip: /probably warm until/ },
  likely: { text: 'warm', state: 'likely_warm', name: /likely warm, low confidence, no timer/, tip: /low-confidence guess with no expiry timer/ },
  chilled: { text: 'cold', state: 'cold', name: /probably cold, 5m TTL observed/, tip: /probably expired at/ },
  unseen: null,
};

let web!: ReturnType<typeof startWeb>;
await new Promise<void>(onListening => { web = startWeb(h, { me: 'operator', port: 0, onListening }); });
const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
const errors: string[] = [];

async function check(page: Page, width: number) {
  for (const [handle, want] of Object.entries(expect)) {
    const row = page.locator(`#team .person[data-handle="${handle}"]`);
    await row.waitFor({ state: 'attached' });
    assert.equal(await row.locator('.chip.warmth').count(), 0, `@${handle}: no pill in the sidebar`);
    const text = row.locator('.warmth-text');
    if (!want) { assert.equal(await text.count(), 0, `@${handle}: blank without evidence`); continue; }
    assert.equal((await text.textContent())?.trim(), want.text, `@${handle} text`);
    assert.match(await text.getAttribute('class') ?? '', new RegExp(`\\b${want.state}\\b`));
    assert.match(await text.getAttribute('aria-label') ?? '', want.name, `@${handle} accessible name keeps the confidence`);
    assert.match(await text.getAttribute('title') ?? '', want.tip, `@${handle} tooltip keeps the estimate details`);
    const s = await text.evaluate(n => {
      const c = getComputedStyle(n), probe = document.createElement('span'); probe.style.borderColor = 'var(--line)'; document.body.append(probe);
      const line = getComputedStyle(probe).borderTopColor; probe.remove();
      return { bg: c.backgroundColor, border: c.borderTopWidth, style: c.borderTopStyle, colour: c.borderTopColor, line, radius: parseFloat(c.borderTopLeftRadius), height: n.getBoundingClientRect().height };
    });
    assert.equal(s.bg, 'rgba(0, 0, 0, 0)', 'outline only: the row background shows through, so text contrast is measured against it');
    assert.equal(s.border, '1px'); assert.equal(s.style, 'solid'); assert.equal(s.colour, s.line, `@${handle} outline uses the chip line colour`);
    assert.ok(s.radius >= s.height / 2 - 0.5, `@${handle} outline is a pill (radius ${s.radius} for height ${s.height})`);
    const box = (await text.boundingBox())!, name = (await row.locator('.person-name').boundingBox())!;
    assert.ok(box.width <= 48, `@${handle} pill is compact (${box.width}px at ${width})`);
    assert.ok(box.x >= name.x + name.width - 0.5, `@${handle} indicator sits after the name, not over it`);
  }
  const colours = await Promise.all(['timer', 'likely', 'chilled'].map(hd => page.locator(`#team .person[data-handle="${hd}"] .warmth-text`).evaluate(n => getComputedStyle(n).color)));
  assert.equal(new Set(colours).size, 3, `three distinct temperature colours at ${width}: ${colours.join(' / ')}`);
}

/** WCAG contrast of the indicator text against the first opaque background behind it (row, then its ancestors). */
const contrast = (page: Page, handle: string) => page.locator(`#team .person[data-handle="${handle}"] .warmth-text`).evaluate(n => {
  const rgb = (s: string) => (s.match(/[\d.]+/g) ?? []).map(Number);
  const lum = ([r, g, b]: number[]) => { const c = [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  let el: Element | null = n, bg = 'rgb(255, 255, 255)';
  while (el) { const b = getComputedStyle(el).backgroundColor, v = rgb(b); if (v.length === 3 || (v.length === 4 && v[3] === 1)) { bg = b; break; } el = el.parentElement; }
  const a = lum(rgb(getComputedStyle(n).color)), z = lum(rgb(bg));
  return { ratio: (Math.max(a, z) + 0.05) / (Math.min(a, z) + 0.05), bg, fg: getComputedStyle(n).color };
});

try {
  for (const scheme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(`${scheme}: ${e.stack || e.message}`));
    const seen: string[] = [];
    for (const handle of ['timer', 'likely', 'chilled']) {
      const row = page.locator(`#team .person[data-handle="${handle}"]`);
      await page.goto(web.url + '/#/team', { waitUntil: 'domcontentloaded' }); await row.locator('.warmth-text').waitFor();
      await page.mouse.move(0, 0);
      const plain = await contrast(page, handle);
      await row.hover(); const hover = await contrast(page, handle);
      await page.goto(web.url + `/#/team/${handle}`, { waitUntil: 'domcontentloaded' });
      await page.locator(`#team .person.on[data-handle="${handle}"] .warmth-text`).waitFor(); await page.mouse.move(0, 0);
      const selected = await contrast(page, handle);
      // Rows sit on --bg/--panel and take --soft when hovered, focused or selected; measure every one directly as well.
      const tokens = await row.locator('.warmth-text').evaluate(n => Object.fromEntries(['--bg', '--panel', '--soft'].map(v => {
        const probe = document.createElement('span'); probe.style.background = `var(${v})`; document.body.append(probe);
        const bg = getComputedStyle(probe).backgroundColor; probe.remove(); return [v, bg];
      })));
      const soft = tokens['--soft'];
      assert.equal(hover.bg, soft, `${scheme} @${handle}: hovered row is on --soft`); assert.equal(selected.bg, soft, `${scheme} @${handle}: selected row is on --soft`);
      const direct = await row.locator('.warmth-text').evaluate((n, bgs) => {
        const rgb = (s: string) => (s.match(/[\d.]+/g) ?? []).map(Number);
        const lum = ([r, g, b]: number[]) => { const c = [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
        const a = lum(rgb(getComputedStyle(n).color));
        return Object.fromEntries(Object.entries(bgs).map(([k, bg]) => { const z = lum(rgb(bg)); return [k, { ratio: (Math.max(a, z) + 0.05) / (Math.min(a, z) + 0.05), bg, fg: getComputedStyle(n).color }]; }));
      }, tokens);
      for (const [what, c] of Object.entries({ plain, hover, selected, ...direct })) {
        assert.ok(c.ratio >= 4.5, `${scheme} @${handle} ${what}: ${c.fg} on ${c.bg} is ${c.ratio.toFixed(2)}:1, below 4.5:1`);
        seen.push(`${handle}/${what} ${c.ratio.toFixed(2)}`);
      }
    }
    if (process.env.WARMTH_SHOTS) await page.locator('.client-sidebar').screenshot({ path: join(process.env.WARMTH_SHOTS, `sidebar-warmth-${scheme}.png`) });
    pass(`${scheme} theme: small-text contrast >= 4.5:1 on plain, hovered and selected rows (${seen.join(', ')})`);
    await context.close();
  }
  for (const width of [1440, 400]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 400 });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(`${width}: ${e.stack || e.message}`));
    await page.goto(web.url + '/#/team', { waitUntil: 'domcontentloaded' });
    if (width === 400) { await page.locator('.drawer-toggle').click(); await page.locator('.client-sidebar').waitFor({ state: 'visible' }); }
    await check(page, width);
    if (process.env.WARMTH_SHOTS) await page.locator('.client-sidebar').screenshot({ path: join(process.env.WARMTH_SHOTS, `sidebar-warmth-${width}.png`) });
    pass(`${width}px: timer, likely warm, cold and blank rows; outlined compact pill, worded, confidence in tooltip and name`);
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log(`sidebar-warmth: ${groups} groups passed`);
} catch (e) {
  console.error(e); process.exitCode = 1;
} finally {
  await browser.close(); web.close(); h.db.raw.close(); rmSync(root, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createProjectsNormalFixture } from '../fixtures/projects-normal.ts';

// The company settings page must scroll far enough to reach its last section.
const fixture = await createProjectsNormalFixture();
try {
  const browser = await chromium.launch({ executablePath: process.env.WEB_BOOT_CHROMIUM });
  try {
    for (const viewport of [{ width: 1280, height: 480 }, { width: 390, height: 640 }]) {
      const page = await browser.newPage({ viewport });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => new URL(route.request().url()).origin === fixture.url ? route.continue() : route.abort());
      await page.goto(fixture.url + '/c/t252-alpha/#/company');
      const last = page.getByRole('button', { name: 'Save rebase reminder', exact: true });
      await last.waitFor();
      const box = await page.locator('#main').boundingBox();
      assert.ok(box);
      await page.mouse.move(box.x + box.width / 2, Math.min(box.y + 100, viewport.height - 10));
      for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 400);
      await page.waitForTimeout(200);
      const bottom = (await last.boundingBox())!.y + (await last.boundingBox())!.height;
      assert.ok(bottom <= viewport.height, `last section button below viewport (${bottom} > ${viewport.height}) at ${viewport.width}px`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 0, 'horizontal overflow at ' + viewport.width);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await fixture.dispose();
}
console.log('Company settings scroll passed in Chromium');

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const attention = readFileSync(new URL('../../src/web/attention.js', import.meta.url), 'utf8');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.route('http://connector-approval.test/**', route => route.request().url().endsWith('/attention.js')
    ? route.fulfill({ contentType: 'text/javascript', body: attention })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html><main></main>' }));
  await page.goto('http://connector-approval.test/');
  await page.evaluate(async () => {
    const { mountAttention } = await import('/attention.js');
    const first = {
      id: 'approval-1', kind: 'connector-approval', status: 'open', asker: '@worker', ticket: 'T-306',
      question: 'Open draft pull request in fixture/example', reason: 'Request from Codex',
      scopes: ['session', 'role', 'project', 'company'],
      action: { arguments: { repository_full_name: 'fixture/example', head: 'ticket/fixture', base: 'master',
        draft: true, body: '<img src=x onerror=alert(1)>' } },
    };
    const second = { ...first, id: 'approval-2' };
    const records = [first, second];
    const submitted = [];
    const host = document.querySelector('main');
    const context = { id: 'fixture', name: 'Fixture' };
    const adapter = { read: async origin => ({
      requests: origin.id === context.id ? records : [], alerts: [], unreadAlerts: 0,
    }) };
    const view = mountAttention({ host, context, adapter, openOrigin: () => {},
      answerConnectorApproval: async decision => {
        submitted.push(decision);
        return true;
      },
      onOutcome: () => {},
    });
    window.fixture = { view, submitted };
  });
  const review = page.getByRole('button', { name: 'Review action' });
  await review.first().click();
  assert.match(await page.locator('pre').innerText(), /ticket\/fixture/);
  assert.match(await page.locator('pre').innerText(), /<img src=x onerror=alert\(1\)>/);
  assert.equal(await page.locator('main img').count(), 0);
  const scope = page.getByLabel('Approval scope');
  assert.deepEqual(await scope.locator('option').allTextContents(), [
    'This action only', 'This session', 'This role', 'This project', 'Everyone in this company',
  ]);
  await scope.selectOption('project');
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await page.getByRole('status').getByText('Action approved.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Allow', exact: true }).isDisabled(), true);
  await review.last().click();
  await scope.selectOption('company');
  await page.getByRole('button', { name: 'Deny', exact: true }).click();
  await page.getByRole('status').getByText('Action denied.').waitFor();
  await page.evaluate(() => window.fixture.view.setContext({ id: 'other', name: 'Other' }));
  assert.equal(await page.getByRole('button', { name: 'Allow', exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.fixture.submitted), [
    { company: 'fixture', id: 'approval-1', decision: 'allow', scope: 'project' },
    { company: 'fixture', id: 'approval-2', decision: 'deny', scope: undefined },
  ]);
  console.log('Attention fixture: exact arguments are shown as text and scoped choices bind to the selected request and company.');
} finally {
  await browser.close();
}
